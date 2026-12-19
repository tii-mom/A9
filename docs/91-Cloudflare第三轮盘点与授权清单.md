# 91 · Cloudflare 第三轮只读盘点与备份/清理授权清单（2026-12-19）

> **本轮严格只读**：使用本机已登录 Wrangler OAuth（`4.174.0`，账号 `ff43…c7a`）对 Cloudflare 实时账号做只读枚举、对旧/测试 D1 做 `SELECT` 聚合计数/只读 Time Travel 书签读取，并做无凭据公网 GET 探测。**没有导出 D1（`d1 export` 未运行）、没有删除/停用/改绑任何 Worker/Pages/D1/Queue/KV/R2/DO/路由/自定义域/DNS/Cron、没有部署、没有注入密钥、没有注册或修改 Telegram Webhook、没有改任何业务开关、没有签名/广播/资金动作。**
> **本页是待业主审批的备份与清理授权单，不是授权本身。** 备份授权 ≠ 删除授权；备份、逐批删除、部署、密钥注入、Webhook 注册、逐域切换各自需要单独授权。本轮未生成真实授权文件、未创建真实备份回执、未执行任何清理。
> 快照：`output/cloudflare-inventory-20261219.json`（0600，gitignored，原始完整只读快照；SHA-256 `23f8e635…b4e5`）；对比基线：`output/cloudflare-inventory-20261218-v2.json`（上轮最终快照；SHA-256 `13d50eae…1747`）。**旧 output 文件未提交，本轮未修改上轮快照。**
> 脱敏证据：`release-evidence/cloudflare-20261219/`（摘要、脱敏 A9 清单、备份/清理授权清单 JSON、README、SHA256SUMS；不含任何密钥值、D1 数据行或非 A9 禁删资源明细）。
>
> **状态注记（2026-12-19 后续）**：B1–B4 已备份（39/39）、C0 20/20 已清理（保留 3 个非空 B4 库）、CD-01 控制台已核实 `a9.lat`/`www.a9.lat` Custom Domain 底层为 `fuse-protocol`（禁删），依赖 `a9-official-web` 路由拦截；最新状态以 `docs/100`/`docs/101`/`docs/102`/`docs/103` 为准。

## 0. 给业主的 60 秒结论

1. **实时枚举成功**：Wrangler `4.174.0` OAuth 仍有效；最终只读复跑 `2026-12-19T01:15:44Z → 01:18:11Z`（北京时间 09:15:44→09:18:11，用时 141s），此前 01:04→01:05 另跑一轮用于活动性对照。结果：**232 条记录 = A9 范围 110 + 范围外 122**；分类 **keep 14 / backup-required 23 / clean-first 23 / clean-after-switch 44 / unknown 8 / forbidden 120**，与上轮 v2 **完全一致**。
2. **与上轮相比：无新增、无消失、无改名、无 class 变更**（按精确 `cleanupId` 对比）。Worker 当前部署/版本/绑定/secret 名称、Pages 最新部署 ID、Queue/KV/R2 均未变；公网 10 个探测的状态码/字节/SHA-256 与上轮一致。**但有 19 条 A9 D1 记录发生变化 = 16 个上轮“未计数”的 backup-required 库本轮补齐只读计数（其中 5 个旧 schema 只能按实际表行数）+ 3 个上轮已计数记录更新（`a9-bronze-testnet-main`、`a9mini-v17-candidate`、`a9-c-lab-ledger`）**：3 个 D1 文件大小增长（bronze-main、v17-candidate、c-lab-alerts）；`a9-c-lab-ledger.rate_limit_counters` 由 489 增至 490。详见 §1.3。
3. **新发现/升级的未结风险**：上轮未计数的恢复副本 `a9-v174-c-recovery-late` 实为 **PENDING_PAYMENT=1、ANOMALY=1**；`a9-v174-c-restore` 有 **未结束宝箱 ACTIVE=1/LOCKED=3、paid_intents_open=1**；`a9-c-lab-alerts` 有 **alert_notifications=319、alert_receipts=4503**；`a9-c-lab-sessions` 有会话/证明 23/31 行；`a9-verify-21c20bf`/`39f14f5` 为旧 v13 风格 schema 且含 purchases/stakes/rounds；`a9mini-v17-candidate` 文件在约 12 分钟内仍增长（17,207,296→17,756,160 字节）。**结论：旧测试/业务库不是静态空库；在备份/在途清零前不得删除任何旧 D1。**
4. **新生产库只读核对通过，未变**：`a9-v175-prod-ledger` UUID `9fecb9bb-06ae-4662-a7c7-d8f15fd019c0`，class=keep；78 张业务表 + `d1_migrations` + `_cf_KV` = 80；`d1_migrations` 仅 `0001_a9_v175_bootstrap.sql` 1 行；种子 6/6/18/1；文件大小 1,261,568 未变；与 v2 对比数据面字段变化 0。Time Travel 书签仅前进（`0000000e…`→`00000012-00000000-00005146-34ad89f5389eccb66c3a7f0766c91694`）；**未写入、未重迁移、未导入旧数据**。39 个旧 A9 D1 本轮均只读取得当前 Time Travel 书签（0 个不可用），仅作备份窗口参考，**不是备份**。
5. **旧站仍在线，绝不能先删旧资源**：`a9.lat` 200（8,298B）、`www.a9.lat` 301→`https://a9.lat/`、`app.a9.lat` 200（11,081B）、`app.a9.lat/a9.json` 200（465B，SHA-256 `3202356a…33eb`，image 指向 `app.a9.lat/assets/token/a9-token-2048.png`）、图标 200（208,594B，SHA-256 `0718ce6f…1d`）、`api.a9.lat/api/health` **503 `PRODUCTION_CONFIG_INCOMPLETE`**、`test.a9.lat` 200、`bronze-testnet.a9.lat` 200、状态页 `a9-v175-status-20261218.pages.dev` 200。新 Worker `a9-v175-prod-api` / 新 Pages `a9-v175-prod-web` **仍不存在、未部署**。
6. **重要基线更正（CD-01）**：旧基线 `a9Domains` 记录的 `a9.lat`/`www.a9.lat` Workers 自定义域 `service` 是 **`fuse-protocol`**（不在 A9 Worker 基线内，且账号有同名非 A9 D1，禁删），而旧 route `a9.lat/*`/`www.a9.lat/*` 指向 `a9-official-web`；`docs/78` 正文把两者都写成 `a9-official-web`。本轮 Wrangler 无法复核 routes/custom domains，**切换/回滚前必须控制台核对实际绑定；`fuse-protocol` 与 `a9-official-web` 均先保留，不得据旧正文假定回滚目标**。详见 §1.4。
7. **本轮授权状态与下一步**：本轮只交付清单，**未执行备份、未删除、未部署、未注入密钥、未切域**。下一批需要业主分别授权：**① 备份窗口**（先 B1 的 11 库 + B2 的 3 旧主库，再 B3 9 库、B4 16 库；共 39 个旧 D1）→ **② 逐批删除授权**（先 C0 的 23 个已备份无依赖测试资源；C1/C2 必须等真实主网部署、新站切域稳定、备份/在途清零；每批单独授权）→ **③ 生产前置**（真实主网五步回执、真实地址替换、Pages 拆分决策、私有配置预检）→ **④ 部署关闭态 Worker/Pages（未绑域）与验收** → **⑤ 密钥注入/Webhook/告警（pilot 阶段）** → **⑥ 逐域切换 `api.a9.lat`→`a9.lat`→`www.a9.lat`→`app.a9.lat`**。

## 1. 证据、方法、实时枚举边界与上轮差异

### 1.1 本轮产出与 SHA-256

| 文件 | 说明 | 大小 | SHA-256 |
|---|---|---:|---|
| `output/cloudflare-inventory-20261219.json` | 实时原始完整快照（0600，gitignored，仅元数据；不提交） | 493,443 B | `23f8e6356d76bbf601d40d299e4b65d821da2b4641fd7b34c331d8dc8dfdb4e5` |
| `output/cloudflare-inventory-20261219.log` | 最终复跑只读日志（gitignored） | 1,816 B | `874b7b537b1a37d2fa5b5b819f77d8754de91368d3a8eb9833deddb8dc100d56` |
| `output/cloudflare-inventory-20261218-v2.json` | 上轮最终基线（仅读取，未修改） | 376,702 B | `13d50eae14b445facaf5adf6359f0f73824e01ce2d73cd3ee4dd7781eccf1747` |
| `release-evidence/cloudflare-20261219/inventory-summary.json` | 脱敏摘要（分类/差异/新库核对/全量旧库计数/探测/限制） | 95,097 B | `c965991d8e40bf6dfc87ce39bcac5828c7e18734fe255b001c32ee8e074ee9e6` |
| `release-evidence/cloudflare-20261219/inventory-a9-redacted.json` | 脱敏 A9 资源清单（仅 `inA9Scope=true` 110 条；账号仅 maskedId） | 414,097 B | `6671a3bf3259a798b6577ee9d766b72631738063392c55b2f649d5e921e0517c` |
| `release-evidence/cloudflare-20261219/backup-authorization-list.json` | 备份授权清单（B1–B4，逐库命令/记录字段；未授权/未执行） | 145,145 B | `66eb1a8cefa6b8aadf2313535096f9bc39cf7b7f117a2aa99324a5633baec87d` |
| `release-evidence/cloudflare-20261219/cleanup-authorization-list.json` | 清理授权清单（C0/C1/C2/保留/未知/manual；未授权/未执行） | 82,006 B | `da594bb50ffb04f2965ceae48d9c44e9cf83ee7827eb7f6bec0e6f8ced57e5c2` |
| `release-evidence/cloudflare-20261219/README.md`、`SHA256SUMS` | 复核说明与最终文件哈希（本页写完后生成） | — | 见该目录 |
| `operations/cloudflare-inventory.mjs` | 只读盘点工具（第三轮扩展：对比、全量 backup-required 计数、legacy schema 行数、书签、只读白名单 gate） | — | `7bbe67330be6614acd0a315e34d1e72c0735c641f4292e1f8537682367caf9aa` |
| `operations/cloudflare-cleanup.mjs` | 仅预览清理计划工具（本轮只加 in-flight 展示与 `IN_FLIGHT_UNRESOLVED` 门禁；仍无执行器） | — | `6cc589e996d40435a2feff52388e88cce33490e6fada78705c03dece1db3ad5f` |
| `operations/tests/cloudflare-cleanup.test.mjs` | 清理/盘点工具测试（10 tests 全通过） | — | `457233fe36fb6355280dbd739cbee99edc914467d3b23b7b99e98db396c975e3` |

> 原始 `output/` 文件、备份和导出文件不进入 Git；`release-evidence/cloudflare-20261219/` 只含脱敏元数据，无密钥值、无 D1 数据行、无备份文件。原始 JSON 仍保留完整非 A9 计数与账号 ID（0600、gitignored）。

### 1.2 实时枚举覆盖与不可枚举项（不得把“不可枚举”当成“不存在/为空”）

| 类别 | 本轮实时只读动作 | 结果/限制 |
|---|---|---|
| Cloudflare 账号 | `wrangler --version`、`wrangler whoami` | Wrangler `4.174.0`，OAuth 有效；账号 `ff431aed…c7a`（文档只写 maskedId） |
| D1 列表 | `wrangler d1 list --json` | 共 51 = A9 40（新生产 1、backup-required 23、clean-first 16）+ 非 A9 11（forbidden，不列名） |
| 新生产 D1 | `d1 info`、`d1 time-travel info`、`d1 execute --remote`（5 条 SELECT：表名/迁移/种子） | 全部成功，`status=ok`，详见 §1.3、§4.4 |
| 旧/测试 D1 计数 | `d1 execute … --remote --json --command SELECT …`（仅 COUNT/json_group_object；`changed_db=false/changes=0/rows_written=0` 断言） | 23 个 backup-required 全部尝试：18 个现行 schema 聚合成功；5 个旧/特殊 schema 触发 `no such table` 后改用 `sqlite_master` 实际表逐一 `COUNT(*)`（排除内部 `_cf_KV`），成功，状态 `legacy-schema-row-counts`；a9-mainnet 仅表名检查（只有 `_cf_KV`） |
| 旧 D1 Time Travel | 39 个旧 A9 D1 逐个 `d1 time-travel info <name> --json` | 39/39 取得只读书签；仅代表读取时点，不等于备份；本轮未导出 |
| Worker | 逐名 `deployments status/list`、`versions view`、`secret list --format json`：基线 35 个 + 候选 3 个 | 35 个旧 Worker 全部存在；`a9-v175-prod-api` 不存在；`a9-v175-prod-web` 不存在（也不是 Pages 项目）；`a9-v175-status-20261218` 不是 Worker（是 Pages 项目）。**账号级“列出全部 Worker”无只读命令，unavailable**；不在基线/候选内的 Worker 不会发现 |
| Pages | `pages project list --json`、全部 11 个 A9 项目 `pages deployment list` | 72 个项目 = A9 11（keep 1、clean-first 6、clean-after-switch 4）+ 非 A9 61（forbidden）；A9 部署记录共 61 条；非 A9 部署未读 |
| Queue | `queues list`、`queues info a9-c-lab-jobs`、`queues info a9-c-lab-dlq` | 9 个 = A9 2（`a9-c-lab-jobs` clean-after-switch、`a9-c-lab-dlq` unknown）+ 非 A9 7；**消息积压数量/正文不可读**（wrangler 不返回） |
| KV | `kv namespace list` | 26 个 = A9 1（`a9-c-lab-shop-signer-tunnel` 057797…） + 非 A9 25；**未读取任何键/值** |
| R2 | `r2 bucket list` | 18 个 = 非 A9 forbidden 16 + unknown 2（`quest-assets`、`quest-assets-dev`，归属未证实）；**未读取对象** |
| Durable Objects | 仅从 Worker 最新版本绑定发现 | 1 个：`CHECKS`（class `LoginCheck`，namespace `05039a3c54324b40a1b8d2d70e6764bc`，绑定 `a9-login-7b2cb32`）；**账号级其他 DO 不可枚举，Wrangler 无 DO 备份/删除命令** |
| Routes / 自定义域 | Wrangler **无只读列表命令**，未复核 | 仅保留旧基线 5 条 route、4 条 Workers 自定义域（`verifiedThisRun=false`）；CD-01 见 §1.4 |
| DNS 记录 / NS | Wrangler 无只读命令，未复核 | 仅有旧基线 zone ID `6409724eaee7fffa2bb897fedf7da087`（a9.lat）；**未枚举 DNS 记录** |
| Cron / triggers | Wrangler 无只读列表命令 | **未列出任何 Cron，不代表不存在**；清理旧 Worker 前必须在控制台核对并停用其 Cron（新环境计划 `*/1 * * * *` 尚未部署） |
| Webhook | 未访问 Telegram Bot API；未枚举 Cloudflare 账号级通知/Webhook | Telegram Webhook 未读未改；Cloudflare 账号级 Webhook/通知不可枚举；不得把本页当 Webhook 现状证据 |
| 历史版本/外部依赖 | 仅各 Worker 最新版本 bindings、各 Pages project 列表 | 历史/已删版本、外部系统/旧 Runner/Pages Functions 的引用不可见；清理前另需控制台/持有人核对 |
| 公网行为 | 10 个无凭据 GET（`a9`、`www`、`app`、`a9.json`、图标、`api/api/health`、`test`、`bronze`、`bronze/api/health`、状态页） | 全部与上轮一致，见 §0.5/§1.3；仅佐证当前行为，不替代控制台 |

### 1.3 与上轮 v2 的差异（`comparison` 已写入快照与证据摘要）

对比口径：按 `cleanupId`（`type:id`/UUID）精确匹配；只比较稳定资源元数据；不把探测时间、Pages 相对时间文案（如“1 day ago”）、evidence 文本、`counts.checkedAt` 当变化；非 A9 仅计数。

| 项目 | 上轮 v2（2026-12-18T15:07:47Z） | 本轮（2026-12-19T01:18:11Z） | 变化 |
|---|---:|---:|---|
| 总记录 | 232 | 232 | 0 |
| A9 范围 / 范围外 | 110 / 122 | 110 / 122 | 0 / 0 |
| keep / backup-required / clean-first / clean-after-switch / unknown / forbidden | 14 / 23 / 23 / 44 / 8 / 120 | 14 / 23 / 23 / 44 / 8 / 120 | 全部 0 |
| A9 资源新增 / 消失 / 改名 | — | — | **0 / 0 / 0** |
| A9 资源字段变化（D1 计数或大小） | — | — | **19**（见下） |
| 非 A9 资源变化（仅计数） | — | — | 1（1 个非 A9 D1 大小变化，未读取/未触碰） |
| Worker 当前部署/版本/绑定/secret 名称 | — | 35/35 存在 | 无变化 |
| Pages 最新部署 ID / 部署数 | — | 11 个项目 | 无变化（仅列表相对时间文案由工具刷新） |
| Queue / KV / R2 / DO 绑定 | — | — | 无变化 |
| 新生产库数据面（uuid/表数/迁移/种子/大小） | 1,261,568；78 表；迁移 1；种子 6/6/18/1 | 同左 | 0 变化；书签仅前进 |
| 公网 10 项探测（状态/字节/SHA-256） | — | — | 全部一致 |

**A9 D1 变化明细（19 条 = 16 条补齐计数 + 3 条此前已计数）：**

- **文件大小增长（3 个 A9 D1）**：
  - `a9-bronze-testnet-main`：1,429,504 → **1,507,328**（+77,824；`PENDING_PAYMENT=1` 未变）；
  - `a9mini-v17-candidate`：17,207,296 → **17,756,160**（+548,864）；且在本轮反复只读中继续增长：01:05:58 为 17,743,872 → 01:11:47 为 17,747,968 → 01:18:11 为 17,756,160；
  - `a9-c-lab-alerts`：1,748,992 → **1,994,752**（+245,760；01:05:58 为 1,990,656 → 01:11:47 起 1,994,752）。
  - 另有 **1 个非 A9 D1** 大小由 1,544,192 → 1,470,464（−73,728）；该库不属 A9、未读取/未触碰、禁删，文档不列其名/ID。
- **行数/大小持续变化的含义**：本工具全部 D1 查询为 SELECT 且 `changed_db=false/rows_written=0`；因此上述大小增长不是本工具写入，提示旧 Worker/Cron/外部调用或存储层活动仍在发生（仅凭只读快照无法确定来源）。`a9-c-lab-ledger.genericCounts.rate_limit_counters` 由 489 → **490**（+1 行），是该库在上轮后有写入的直接计数证据。**保守结论：旧测试库仍可能被访问/写入；备份前应先停旧入口/Cron/外部调用，并在切换/删除前补“最终一致快照”。**
- **16 个 backup-required 库由 `not-checked` 补齐为只读计数**（含 5 个 legacy-schema 行数）：`a9-account-t13-719ed5c`、`a9-bronze-testnet-sessions`、`a9-c-lab-alerts`、`a9-c-lab-sessions`、`a9-isolated-c3f6381`、`a9-qa-f7dcef9-empty`、`a9-qa-silver-r5-20261211-8d6c4b2f`、`a9-readonly-20261212-62e4e24`、`a9-v174-c-phone-auth-test`、`a9-v174-c-phone-lab-test`、`a9-v174-c-recovery-late`、`a9-v174-c-restore`、`a9-v174-c-test`、`a9-verify-21c20bf`、`a9-verify-39f14f5`、`a9-verify-fbfeb35`。
- **`a9mini-v17-candidate` 的 generic 计数新补齐**：`admin_audit_logs=16`、`quest_cards=80`、`rounds_cache=4`（上轮因 generic=false 未取）；其余关键计数不变。
- **无新增/消失资源、无分类变化**：新生产 D1 仍 keep；状态页 `a9-v175-status-20261218` 仍 keep；新 Worker/Pages 仍未出现；非 A9 forbidden 120 数量不变。

### 1.4 基线矛盾/纠正（CD-01，必须控制台复核）

旧基线 `output/cloudflare-inventory-20261218.json` 的 `a9Domains`（上一轮通过 Cloudflare API 只读取得）显示：

| 基线自定义域 ID | hostname | 基线 `service` | 旧基线 route（pattern → script） | 本轮处理 |
|---|---|---|---|---|
| `42085c8ddd606f8bb1b3cc9cab18fb8eac7eeaa2` | `a9.lat` | **`fuse-protocol`** | `a9.lat/*` → `a9-official-web`（route `488d85cd…`） | 域名 keep；**两种绑定目标均保留**；切换前控制台记录当前真实绑定 |
| `f03cb5a5d0a1a182e49324dd5c317bdb1d1ab411` | `www.a9.lat` | **`fuse-protocol`** | `www.a9.lat/*` → `a9-official-web`（route `6270820b…`） | 同上 |
| `9c3f0b7f67eb28ea5b3fb07f6dabc5e0f9774ab7` | `api.a9.lat` | `a9mini-v15-worker-production` | — | 同上；旧 API 当前 503，非删域理由 |
| `55e741c5805dd59ddeee7b44a5d9553b8288c543` | `bronze-testnet.a9.lat` | `a9-bronze-testnet-gateway` | `bronze-testnet.a9.lat/api/*` → gateway | unknown，先保留 |

- `docs/78` 正文把 `a9.lat`/`www.a9.lat` 的自定义域 `service` 写成了 `a9-official-web`，与本轮核对到的旧基线 JSON 不一致；**两者可能同时存在（route 与 custom domain 并存），但实际谁服务公网只能由控制台/API 确认**。公网 `a9.lat` 返回 A9 旧站页面（8,298B），不能证明是 `a9-official-web` 而非 `fuse-protocol`。
- **`fuse-protocol` 不在 A9 Worker 基线 35 个名称内；账号内还有同名非 A9 D1（按上一轮范围 forbidden/禁删，本轮未读取其数据、未触碰）。** 它不是本轮清理对象；**禁止删除/改绑该 service 或同名 D1**。`a9-official-web` 同样保留到控制台核对完成。
- **切换/回滚要求**：切换前在控制台/API 只读记录 `a9.lat`、`www.a9.lat`、`api.a9.lat`、`app.a9.lat` 的**全部** route/custom domain 当前 ID、目标 service/environment、证书；回滚按切换前实际记录恢复，不得照抄旧正文假定 `a9-official-web` 即可回滚。切域前如无法解释 `fuse-protocol` 绑定，停止切域并先让业主确认。

## 2. 在途/未结责任（只读聚合，不是完整对账）

> 口径：仅通过 `wrangler d1 execute <db> --remote --json --command "SELECT …"` 执行 `COUNT(*)` / `json_group_object` 类聚合；**未读取或导出任何数据行**，未作完整对账。所有查询均断言 `changed_db=false/changes=0/rows_written=0`。`flags` 是工具按阈值/状态汇总的“需人工确认”提示，不代表法律定性或最终资金责任；`ANOMALY`/`VERIFIED`/`PENDING_PAYMENT`/旧 v13 `decided/sending` 等语义须由业主/业务按代码与订单明细确认。**未清零或未确认前一律不得删除对应库/网关/Worker。**

### 2.1 重点旧业务/在途库（6 个现行 schema 有 flags + 旧生产/业务三主库；另附 account-t13 对照）

| 库名 | UUID | 本轮只读关键计数（非零项；未列项为 0） | flags / 人工关注 | 备份批 |
|---|---|---|---|---|
| `a9-c-lab-ledger` | `540a3d77-0e4a-400e-9a99-a65f962db99d` | 订单 3（COMPLETED 2、EXPIRED 1）；出账 2（A9:CONFIRMED 2）；支付意图 16（全部 VERIFIED）；入金 5（**ANOMALY 1**、CONFIRM 2、IGNORE_DUST 2）；质押意图 3（全部 **VERIFIED**，`stake_intents_not_closed=3`）；退款出账 0、退款项 0；`quest_cards=6`、`rate_limit_counters=490`（上轮 489→+1）、`d1_migrations=46`、种子 6/6/18 | flags：`入金决策非正常终态：ANOMALY=1`；`未关闭质押意图：VERIFIED=3`。**仍有活动**（rate_limit +1）；ANOMALY/VERIFIED 语义需人工核对，测试痕迹也不能直接视为可删 | **B1** |
| `a9-bronze-testnet-main` | `1d84e595-f13d-4fef-9e66-67981566cea2` | 订单 2（**PENDING_PAYMENT 1**、REFUNDED 1）；出账 1（REFUND:CONFIRMED 1，未结退款 0）；入金 3（CONFIRM 1、IGNORE_DUST 2）；意图 2（VERIFIED 2）；其余 0；`d1_migrations=46`、种子 6/6/18；大小 +77,824 | flags：`在途/非终态订单：PENDING_PAYMENT=1`。**1 笔非终态订单未查清前禁删主库、sessions、gateway 与相关路由/域**；上轮结论保持 | **B1** |
| `a9mini-v17-candidate` | `a408ed6c-01b7-4786-9019-7dd64f49c242` | 订单 17（COMPLETED 14、EXPIRED 3）；出账 14（A9:CONFIRMED 14）；入金 166（**ANOMALY 93**、CONFIRM 14、IGNORE_DUST 59）；宝箱 5（**LOCKED 4、READY 1**；未结束 5）；质押意图 1（**VERIFIED 1**）；`admin_audit_logs=16`、`quest_cards=80`、`rounds_cache=4`、`user_chests=5`、`d1_migrations=43` | flags：`ANOMALY=93`；`未结束宝箱：LOCKED=4，READY=1`；`未关闭质押意图：VERIFIED=1`。**文件大小持续增长**（17,207,296→17,756,160，约 12 分钟）；仍有未结测试/宝箱/质押责任，禁删 | **B1** |
| `a9-testnet-v13` | `eb390ee6-489a-472e-904a-2503041833e8` | 旧 v13 schema：`presale_purchases=12`（**decided 5、sending 1**、settled 6）；**含 `refund_nano>0` 的 purchases=11**；`presale_refund_receipts=0`；`refund_ledger=3`（claim 2、credit 1）；`payout_lists` 空；`claims=0`；`stakes=2`；`users=1` | flags：`未 settled：decided=5，sending=1`；`含应退金额 purchases=11；refund_receipts=0`；`refund_ledger 行数=3`。**未确认退款/入金结算责任前禁删**；不能以 `payout_lists` 为空当成已退 | **B1** |
| `a9-v174-c-recovery-late` | `5689e438-62bd-4742-8a7a-6d06eb7de454` | **上轮未计数，本轮新发现**：订单 1（**PENDING_PAYMENT 1**）；入金 1（**ANOMALY 1**）；`referrals=1`、`d1_migrations=46`；其余 0 | flags：`在途/非终态订单：PENDING_PAYMENT=1`；`入金决策非正常终态：ANOMALY=1`。**不是空恢复副本**；先备份并核对 PENDING/ANOMALY 来源，禁删 | **B1** |
| `a9-v174-c-restore` | `b2bf8136-8057-42eb-882c-c72953c310a0` | **上轮未计数，本轮新发现**：订单 1（COMPLETED 1）；出账 1（A9:CONFIRMED 1）；**付费意图 1 且未取消（`paid_intents_open=1`）**；宝箱 5（**ACTIVE 1、LOCKED 3**、OPENED 1；未结束 4）；入金 1（CONFIRM 1）；`quest_cards=28`、`referrals=1`、`user_chests=5`、`d1_migrations=46` | flags：`未结束宝箱：ACTIVE=1，LOCKED=3`；另有 `paid_intents_open=1` 未自动列入 flags，须一并核对。**不得按恢复副本直接删** | **B1** |
| `a9mini-v15-prod` | `a4bb4edf-1f3c-44a2-94d7-ec73aac60bcd` | 31 项关键资金/订单/宝箱/质押指标**全 0**；generic 仅种子 6/6/18、`d1_migrations=43`，其余计数 0 | 无 flags；旧生产库（绑定 `a9mini-v15-worker-production`）。零计数只读证据不免除备份/还原/对账 | **B2** |
| `a9-v174-c-prod` | `20288a31-b8b6-4ea7-a6f3-1b789d37bacf` | 31 项关键指标全 0；种子 6/6/18、`d1_migrations=46`，其余 0 | 无 flags；旧 v174 “prod”（绑定 `a9-v174-c-api-prod`）；是否仍有外部调用待确认，先保留并备份 | **B2** |
| `a9-v174-c-business` | `a04d2aac-1f33-4a88-a6b1-2d0ea491acdf` | 31 项关键指标全 0；种子 6/6/18、`d1_migrations=46`，其余 0 | 无 flags；旧业务库，先保留并备份 | **B2** |
| `a9-account-t13-719ed5c`＊ | `c0fd3a2a-e7e4-4c50-98d0-4bfd785d2d5e` | 31 项关键指标全 0；`admin_audit_logs=4`、`rate_limit_counters=33`、种子 6/6/18、`d1_migrations=46` | 无 flags（B3 中唯一带较多会话/审计计数的旧账号库）；仍须备份 | **B3** |

> ＊`a9-account-t13-719ed5c` 属 B3，为便于对照列此；B3 全部 9 库见 §4 表。

### 2.2 旧/特殊 schema 库：现行关键聚合不适用，按实际表只读 `COUNT(*)`（5 个，全部 B1）

这 5 个库缺 `presale_orders` 等现行表，现行口径的 31 项聚合查询报 `no such table`（`SQLITE_ERROR`），**不能按 0 或“无法访问”处理**。工具读取 `sqlite_master` 实际表名后，用单条 SELECT 对每张用户表 `COUNT(*)`（不含内部 `_cf_KV`）；未读取任何数据行。结果为 `legacy-schema-row-counts`，仍带 flags，备份窗口必须按实际结构人工映射/核对业务语义。

| 库名 | UUID | 表结构探测 | 有数据表：行数（未列用户表为 0） | 判断/注意 |
|---|---|---|---|---|
| `a9-c-lab-alerts` | `bb8be000-e6db-48ba-8afc-1cf606d5ea98` | 用户表 2（+`_cf_KV`）：`alert_notifications`、`alert_receipts` | **`alert_notifications=319`、`alert_receipts=4503`** | 不是空库/纯结构；告警状态/回执量大，必须备份并按实际表对账；大小 +245,760 |
| `a9-c-lab-sessions` | `e32a0ef2-4a21-44ee-8882-236810f8c887` | 用户表 3（+`_cf_KV`）：`auth_wallet_proof_payloads`、`auth_wallet_sessions`、`referral_short_codes` | `auth_wallet_proof_payloads=31`、`auth_wallet_sessions=23`、`referral_short_codes=0` | 有会话/证明载荷状态；可能含有效会话或绑定，必须先备份、核对后清理 |
| `a9-v174-c-phone-lab-test` | `b2f59ca6-5fc4-4c64-9d58-47734d404c0f` | 用户表 3（+`_cf_KV`）：`full_jobs`、`full_state`、`mobile_run` | `full_state=1`、`mobile_run=1`（`full_jobs=0`） | 旧手机测试状态，有任务状态行；不是空库；先备份/核对 |
| `a9-verify-21c20bf` | `87b9892f-f038-4305-a20b-b1318d57e6a1` | 用户表 40（+`_cf_KV`）=41；旧 v13 风格表含 `presale_purchases`、`claims`、`stakes`、`payout_lists`、`refund_ledger`、`rounds` 等 | **`presale_purchases=2`、`stakes=3`、`refund_ledger=2`、`claim_events=3`、`burn_ledger=1`、`rounds=10`、`round_rewards=2`、`users=1`、`config=25`、`admin_events=22`、`metrics=27`、`rate_limit=3`、`auto_jobs=1`、`candles=3`、`junxiang=1`、`presale_config_changes=1`、`reward_attribution_boundary=1`、`reward_attribution_history=1`、`unlock_pool=1`、`d1_migrations=34`**（`claims=0`、`payout_lists=0`、`presale_refund_receipts=0`） | **存在购买/质押/退款账本行，不能当空测试库**；须按旧 schema 字段核对购买状态/质押/退款/领奖责任；不得把不适用写成通过 |
| `a9-verify-39f14f5` | `c8c5cee2-c78b-44d0-a2d5-6c9721a0ca1b` | 用户表 36（+`_cf_KV`）=37；旧 v13 风格表 | **`rounds=10`、`stakes=2`、`admin_events=10`、`config=25`、`metrics=29`、`rate_limit=1`、`unlock_pool=1`、`d1_migrations=31`**（`presale_purchases=0`、`claims=0`、`payout_lists=0`、`refund_ledger=0`、`users=0`） | 有 2 条 VERIFIED(?) `stakes` 记录与 10 个轮次；不因购买表 0 就当空库；先备份/核对 |

### 2.3 其余 B3 无 flags 的 backup-required 库（8 个，另 account-t13 见 §2.1）

以下 8 库 31 项关键资金指标均为 0，但仍有种子/迁移、会话/限流/审计或恢复状态；**未清零前不得删除**：

| 库名 | UUID | generic 非零计数（除固定种子 6/6/18 外） | 绑定 |
|---|---|---|---|
| `a9-bronze-testnet-sessions` | `edd0530e-8c41-4e77-a907-b893c8bfbdf7` | `d1_migrations=46`；其余 generic 0 | a9-bronze-testnet-gateway |
| `a9-isolated-c3f6381` | `a698f65a-ae46-4567-95d9-fbf5d4ead48d` | `d1_migrations=43`；其余 0 | a9-isolated-c3f6381 |
| `a9-qa-f7dcef9-empty` | `ccc22581-ed68-43ae-aff2-d2ba36a6e1f8` | `d1_migrations=45`；其余 0 | a9-qa-f7dcef9 |
| `a9-qa-silver-r5-20261211-8d6c4b2f` | `31670814-7b82-4e04-b8e9-f1b8ee155d82` | `d1_migrations=45`；其余 0 | a9-qa-pilot-mac-8d6c4b2f |
| `a9-readonly-20261212-62e4e24` | `37822eec-1e1b-4659-825a-f88c17b3404a` | `rate_limit_counters=5`、`d1_migrations=46` | a9-readonly-20261212-62e4e24 |
| `a9-v174-c-phone-auth-test` | `4e428117-7cc8-45b6-9728-b27da3f89b57` | `admin_audit_logs=1`、`rate_limit_counters=54`、`d1_migrations=46` | a9-v174-c-phone |
| `a9-v174-c-test` | `0b908874-552d-4029-9715-388d3c083be4` | `admin_audit_logs=25`、`rate_limit_counters=62`、`d1_migrations=46` | a9-v174-c-account、a9-v174-c-check |
| `a9-verify-fbfeb35` | `578dd159-ac1c-4495-a175-884be5a188be` | `d1_migrations=43`；其余 0 | a9-verify-fbfeb35 |

> 上轮提到 `a9-qa-f7dcef9-empty` 等未见资金计数；本轮补齐后仍不能排除未列入的表/历史恢复数据；备份窗口逐表记录行数并对账。

### 2.4 `a9-mainnet` 空壳确认与 B4 未计数说明

- `a9-mainnet`（`39fca8d8-6ade-450e-91ac-0de4bed85fea`，12,288B）：`sqlite_master` 仅 `_cf_KV`，0 张业务表；归 clean-first（B4/C0）。仍需备份回执与删除授权，不可因“空壳”跳过备份。
- 16 个 clean-first D1（B4/C0）本轮**未做关键计数**：不得视为空库或无在途责任；备份窗口必须逐库导出、还原、按实际 schema 记录行数/关键计数并核对。若其中存在旧 schema，不套用现行 31 项指标，不能把“不适用”写成“通过”。
- 非 A9 的 11 个 D1 全部 forbidden，本轮未读取、未计数、禁删。

## 3. 精确分类与保护边界（按真实资源 ID/名称，不按前缀）

### 3.1 资源分类矩阵（与快照 `summary` 一致）

| 类型 | 观测数 | A9 范围 | 范围外 | keep | backup-required | clean-first | clean-after-switch | unknown | forbidden |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| D1 数据库 | 51 | 40 | 11 | 1 | 23 | 16 | 0 | 0 | 11 |
| Workers（逐名复核） | 35 | 35 | 0 | 0 | 0 | 1 | 33 | 1 | 0 |
| Pages 项目 | 72 | 11 | 61 | 1 | 0 | 6 | 4 | 0 | 61 |
| Queues | 9 | 2 | 7 | 0 | 0 | 0 | 1 | 1 | 7 |
| KV 命名空间 | 26 | 1 | 25 | 0 | 0 | 0 | 1 | 0 | 25 |
| R2 桶 | 18 | 0 | 18 | 0 | 0 | 0 | 0 | 2 | 16 |
| Durable Object 命名空间（仅绑定发现） | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 0 |
| 公网端点/内容（虚拟保护项） | 8 | 8 | 0 | 6 | 0 | 0 | 1 | 1 | 0 |
| Worker routes（仅旧基线，未复核） | 5 | 5 | 0 | 0 | 0 | 0 | 4 | 1 | 0 |
| Workers 自定义域（仅旧基线，未复核） | 4 | 4 | 0 | 3 | 0 | 0 | 0 | 1 | 0 |
| 账号 | 1 | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| DNS 区域 `a9.lat` | 1 | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| Telegram Bot `@A9_TonBot`（非 Cloudflare） | 1 | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| **合计** | **232** | **110** | **122** | **14** | **23** | **23** | **44** | **8** | **120** |

- **A9 范围 110** = keep 14 + backup-required 23 + clean-first 23 + clean-after-switch 44 + unknown 6（A9 部分）；**范围外 122** = forbidden 120 + unknown 2（R2 `quest-assets`、`quest-assets-dev`，归属未证实）。非 A9 资源不列名称/ID、不生成任何清理命令、全部禁删。
- `clean-first` 仅表示“无已知当前依赖的旧测试/演练/暂存/仅 pages.dev 资源/空壳”，**不是删除授权，也不是“确认无数据”**；D1 删除一律要求备份回执。`backup-required` 必须先备份、还原、核清在途；`clean-after-switch` 必须等真实新站部署并切域稳定；`unknown` 全部保留。

### 3.2 必须保留 / 禁删（keep 14 项 + 受保护非 A9 绑定）

| 保留对象 | 真实 ID / 证据 | 说明 |
|---|---|---|
| Cloudflare 账号 | `ff43…c7a` | 保留；禁止登出/删除/改 OAuth/改账号级安全设置；文档不写邮箱/完整 ID |
| 区域 `a9.lat` | zone ID `6409724eaee7fffa2bb897fedf7da087`（旧基线） | 保留区域/NS/整域关系；DNS 记录未枚举；不得触碰 NS/整域 |
| 域名 `a9.lat`、`www.a9.lat`、`api.a9.lat` | 自定义域 `42085c8d…`、`f03cb5a5…`、`9c3f0b7f…`（旧基线） | 域名本身必须保留；当前绑定见 §1.4；只允许在切域授权中改绑，不得按“清理”删除 |
| Telegram Bot `@A9_TonBot` | 非 Cloudflare；旧 Worker 变量名可见 A9_TonBot | 禁删/禁封；Webhook 迁移单独授权；本轮未访问 Bot API |
| 新生产 D1 `a9-v175-prod-ledger` | UUID `9fecb9bb-06ae-4662-a7c7-d8f15fd019c0` | keep；禁止写入/重迁移/导入旧账/删除；详见 §4.4 |
| Pages `a9-v175-status-20261218` | 最新部署 `2ad89bf7-7b45-4e97-b3bd-5ca19f273a0a`（source `17070a2`） | 新 v17.5 只读状态页（仅 pages.dev，1 个部署）；保留 |
| `https://a9.lat/`、`https://www.a9.lat/`、`https://app.a9.lat/` | 公网 200/301/200；`www`→`https://a9.lat/` | 入口保持可用；新站接管前旧目标保留 |
| `https://app.a9.lat/a9.json` | 200，`application/json`，465B，SHA-256 `3202356a4e038e2da2d0fc393b3fb0e6b9a7cb356ce22afb066d757c592933eb`；name=A9, symbol=A9, decimals=9；image=`https://app.a9.lat/assets/token/a9-token-2048.png` | Jetton 元数据端点；**当前由旧 Pages `a9-mini-app` 唯一托管**；新站必须同等提供并实测 200/内容正确后才可退役旧 Pages |
| `https://app.a9.lat/assets/token/a9-token-2048.png` | 200，`image/png`，208,594B，SHA-256 `0718ce6f4f3ebc2a401941d216d60b78e948fb523658522d9064cc36b9da1f1d` | 图标当前由旧 Pages `a9-mini-app` 托管；与 a9.json 同步迁移验证 |
| `https://api.a9.lat/api/health` | 503 `PRODUCTION_CONFIG_INCOMPLETE`（374B） | API 域名/路径必须保留；旧 Worker 缺主网配置，不是删域/删服务依据；未来新 Worker 切域后应返回健康 |

**受保护的非 A9 绑定（CD-01）**：基线自定义域记录中 `a9.lat`/`www.a9.lat` 的 `service=fuse-protocol`（不在 A9 Worker 基线内）；同名 D1 以及账号内其余非 A9 资源（120 forbidden + 2 unknown R2）**全部禁删、禁改绑**，本轮未读取其数据、未列其名/ID（除本处必要的绑定名用于说明回滚风险）。

### 3.3 unknown 8 项（全部保留，不生成清理命令）

| cleanupId / 名称 | 类型 | 归属/未决原因 | 处置 |
|---|---|---|---|
| `worker:a9-login-7b2cb32` | Worker（class unknown） | 绑定 DO `CHECKS`/LoginCheck；非普通无状态旧 Worker | 先保留；需控制台核对 Cron/路由/使用方；DO 状态不可用 Wrangler 备份/删除 |
| `durable-object-namespace:05039a3c54324b40a1b8d2d70e6764bc` | DO 命名空间（`LoginCheck`，绑定 `CHECKS`） | 账号级其他 DO 未枚举；Wrangler 无备份/删除命令 | 保留；需控制台/API 单独评估与处理 |
| `queue:020ea4c0318a4c1889b8b32c94894ad4` | Queue `a9-c-lab-dlq` | DLQ 可能含失败消息；Wrangler 不可读积压/正文 | 保留；待控制台确认内容/是否清空 |
| `r2-bucket:quest-assets` | R2 桶 | 名称可能与 A9 任务卡素材有关，归属未证实；旧基线 A9 R2=0 | 保留；未读取对象；需业主确认归属 |
| `r2-bucket:quest-assets-dev` | R2 桶 | 同上 | 同上 |
| `worker-route:d5eccd140a484df491d7afeb3d22d778` | route `bronze-testnet.a9.lat/api/*` → `a9-bronze-testnet-gateway` | 是否随 test 退役未获指示；仅旧基线未复核 | 保留；控制台核对后再议 |
| `worker-custom-domain:55e741c5805dd59ddeee7b44a5d9553b8288c543` | 自定义域 `bronze-testnet.a9.lat` → gateway | 同上 | 保留 |
| `public-endpoint:https://bronze-testnet.a9.lat/` | 公网端点（200，2,157B） | 青铜测试网退役范围未定 | 保留 |

另：`a9-bronze-testnet-gateway`（Worker）、`a9-bronze-testnet-web`（Pages）、D1 `a9-bronze-testnet-main`/`sessions`、以及上述 route/domain/endpoint 共同构成 bronze 组；**业主未明确“bronze 随 test.a9.lat 退役”前全部保留**（D1 也先按 B1/B3 备份，但删除另需确认）。

## 4. 可直接审批的备份清单（仅清单；本轮未导出、无备份回执）

> **备份授权与删除授权分开。** 以下为建议业主批准的一次“备份窗口”范围与顺序；本轮没有执行任何 `d1 export`、没有读取/导出数据行、没有生成备份文件或真实回执。只有获授权后才能按 §4.1 步骤操作；备份失败/还原失败/对账不清的资源保留，不得删除。

### 4.1 受控目录、记录字段与执行步骤（备份窗口）

- **目录**：仓库外受控目录，建议 `$HOME/Library/Application Support/A9/backups/20261219/<B批>/<db-name>/`；目录 `0700`、文件 `0600`，**禁止写入仓库、`output/`、Git、聊天或发给第三方**；备份与凭据/OAuth 分离；建议置于加密磁盘并按业主保留期（至少覆盖上线稳定观察期）离线保存。下表的 `$BACKUP_DIR` 即 `$HOME/Library/Application Support/A9/backups/20261219/<B批>`。
- **逐库必须记录**（写入受控目录内 `backup-receipt.json`/清单，脱敏副本可另给验收）：
  1. 备份时间（UTC，ISO-8601）、操作人/审批人、授权单号、Wrangler 版本（`4.174.0`）；
  2. D1 `name`、`uuid`、`d1 info` 只读结果（与本文/快照核对一致）；
  3. 备份窗口重新读取的 **Time Travel 书签与时间戳**（`d1 time-travel info <db> --json`；不可用则记录原因，不能编造；本文书签仅是本轮读取时点参考）；
  4. 导出命令、导出文件路径/大小、**SHA-256**（`shasum -a 256`）；
  5. **隔离还原**：还原到全新 SQLite 文件，记录还原结果；`PRAGMA integrity_check` 必须为 `ok`；**结构与表数/表名哈希**；**逐表行数**或等价可核对的计数；关键业务计数与本文 §2 对照；
  6. **对账结论**：现行 schema 库运行 `node operations/reconcile.mjs --db "$BACKUP_DIR/<name>/restore.sqlite" --json`（若适用）；旧 v13/特殊 schema 库按实际结构人工逐表/业务语义核对（不得把“不适用”写成“通过”）；未结/退款/宝箱/质押/ANOMALY 逐项列处置；
  7. 备份回执（给工具 `--backup-receipt` 用）：`receipts[cleanupId] = { sha256: <64hex>, backedUpAt: <ISO>, restoreVerified: true }`；`restoreVerified: true` 只能在还原成功、`integrity_check=ok`、结构/行数/对账完成并留档后填写。**KV/Queue/DO 不能靠 `d1 export` 形成回执**，见 §4.5。
- **逐库步骤（仅在获备份授权后；命令均为计划，本轮未执行）**：

```sh
export BACKUP_DIR="$HOME/Library/Application Support/A9/backups/20261219/<B批>"
export DB="<db-name>"
mkdir -p "$BACKUP_DIR/$DB" && chmod 700 "$BACKUP_DIR" "$BACKUP_DIR/$DB"
wrangler d1 info "$DB" --json                       # 只读：核对 name/uuid
wrangler d1 time-travel info "$DB" --json           # 只读：记录当前 bookmark/时间
wrangler d1 export "$DB" --remote --output "$BACKUP_DIR/$DB/d1.sql"   # 外部读取/导出：仅获授权后
shasum -a 256 "$BACKUP_DIR/$DB/d1.sql" | tee "$BACKUP_DIR/$DB/d1.sql.sha256"
sqlite3 "$BACKUP_DIR/$DB/restore.sqlite" < "$BACKUP_DIR/$DB/d1.sql"   # 全新文件，禁止覆盖已有备份
sqlite3 "$BACKUP_DIR/$DB/restore.sqlite" 'PRAGMA integrity_check;'    # 必须 ok
# 记录结构/逐表行数/关键计数；现行 schema 可运行：
node operations/reconcile.mjs --db "$BACKUP_DIR/$DB/restore.sqlite" --json
# 写入受控备份回执与元数据；核对回执后另获删除授权！
```

> 提示：`wrangler d1 export` 是外部读取与导出，本轮**没有授权、没有执行**；输出不要打印到终端/日志，避免数据进入 shell 历史或聊天。`backup-receipt.json` 是真实数据元数据（含 sha256 等），按受控凭据级别保管；提交验收只用脱敏摘要。

### 4.2 备份批次总览（39 个旧 A9 D1，全部待授权）

| 批次 | 范围 | 库数 | 为什么/顺序 | 删除关联 |
|---|---|---:|---|---|
| **B1** | 有在途/未结 flags 或旧 schema 计数不可用的 backup-required 库 | **11** | **最先备份**：在途/退款/宝箱/质押/告警/会话风险最高；不先备份就无法谈任何删除 | C2（清零+回执后另批授权） |
| **B2** | 旧生产/业务三主库 `a9mini-v15-prod`、`a9-v174-c-prod`、`a9-v174-c-business` | **3** | 关键计数为 0，但仍先完整备份/还原/对账；旧绑定 Worker 仍存在 | C2 |
| **B3** | 其余无 flags 的 backup-required 测试/恢复/会话库 | **9** | 关键资金指标 0，但含会话/限流/审计/绑定；备份后仍需在途核对 | C2 |
| **B4** | 全部 clean-first 旧测试/演练/暂存/空壳 D1 | **16** | 删除前置备份；同时补实际结构计数/对账；未备份不得删 | C0（先备份再逐 ID 授权删除） |
| **新生产** | `a9-v175-prod-ledger` | **0（不导出）** | keep，不参与删除；无需为删除导出；结构基线/可选恢复归档见 §4.4 | 永不删 |

> 合计：23 个 backup-required + 16 个 clean-first = **39 个旧 D1 备份对象**。`a9-mainnet` 空壳在 B4；不因空壳跳过回执。新生产库不在 B1–B4。

### 4.3 B1–B4 逐库备份清单（精确名称/UUID/大小/绑定/flags/书签/计划导出命令）

#### B1 · 先备份：有在途/未结提示或计数不可用（11 库）

按只读盘点 flags 自动选出；含 6 个现行 schema 有未结/异常提示库 + 5 个旧/特殊 schema 导致关键聚合不可用库。任何删除前必须先导出、隔离还原、按实际结构核对在途/退款/宝箱/质押语义；未清零前不得删。

| 库名 | UUID | 大小(bytes) | 绑定 Worker | 在途/未结 flags | 当前书签（读取时点，截断） | 计划导出命令（仅计划，不执行） |
|---|---|---:|---|---|---|---|
| `a9-bronze-testnet-main` | `1d84e595-f13d-4fef-9e66-67981566cea2` | 1,507,328 | a9-bronze-testnet-gateway | 在途/非终态订单：PENDING_PAYMENT=1 | 00000011-0000…1119996b | `wrangler d1 export a9-bronze-testnet-main --remote --output "$BACKUP_DIR/a9-bronze-testnet-main/d1.sql"` |
| `a9-c-lab-alerts` | `bb8be000-e6db-48ba-8afc-1cf606d5ea98` | 1,994,752 | a9-c-lab-readback、a9-c-lab-receiver | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 00000059-0000…9a5d8443 | `wrangler d1 export a9-c-lab-alerts --remote --output "$BACKUP_DIR/a9-c-lab-alerts/d1.sql"` |
| `a9-c-lab-ledger` | `540a3d77-0e4a-400e-9a99-a65f962db99d` | 1,380,352 | a9-c-lab-api、a9-c-lab-consumer、a9-c-lab-executor、a9-c-lab-observer、a9-c-lab-watch | 入金决策非正常终态：ANOMALY=1；未关闭质押意图：VERIFIED=3 | 00000043-0000…a561f070 | `wrangler d1 export a9-c-lab-ledger --remote --output "$BACKUP_DIR/a9-c-lab-ledger/d1.sql"` |
| `a9-c-lab-sessions` | `e32a0ef2-4a21-44ee-8882-236810f8c887` | 81,920 | a9-c-lab-api | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 0000003e-0000…6c961f3f | `wrangler d1 export a9-c-lab-sessions --remote --output "$BACKUP_DIR/a9-c-lab-sessions/d1.sql"` |
| `a9-testnet-v13` | `eb390ee6-489a-472e-904a-2503041833e8` | 29,745,152 | — | presale_purchases 未 settled：decided=5，sending=1；含应退金额的 purchases：11；refund_receipts=0；refund_ledger 行数：3 | 0000008f-0000…38862999 | `wrangler d1 export a9-testnet-v13 --remote --output "$BACKUP_DIR/a9-testnet-v13/d1.sql"` |
| `a9-v174-c-phone-lab-test` | `b2f59ca6-5fc4-4c64-9d58-47734d404c0f` | 40,960 | a9-v174-c-phone | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 00000015-0000…265c7218 | `wrangler d1 export a9-v174-c-phone-lab-test --remote --output "$BACKUP_DIR/a9-v174-c-phone-lab-test/d1.sql"` |
| `a9-v174-c-recovery-late` | `5689e438-62bd-4742-8a7a-6d06eb7de454` | 1,257,472 | — | 在途/非终态订单：PENDING_PAYMENT=1；入金决策非正常终态：ANOMALY=1 | 00000006-0000…2625941c | `wrangler d1 export a9-v174-c-recovery-late --remote --output "$BACKUP_DIR/a9-v174-c-recovery-late/d1.sql"` |
| `a9-v174-c-restore` | `b2bf8136-8057-42eb-882c-c72953c310a0` | 1,273,856 | — | 未结束宝箱：ACTIVE=1，LOCKED=3 | 00000006-0000…7c6f389c | `wrangler d1 export a9-v174-c-restore --remote --output "$BACKUP_DIR/a9-v174-c-restore/d1.sql"` |
| `a9-verify-21c20bf` | `87b9892f-f038-4305-a20b-b1318d57e6a1` | 507,904 | a9-verify-21c20bf | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 0000000e-0000…828ec074 | `wrangler d1 export a9-verify-21c20bf --remote --output "$BACKUP_DIR/a9-verify-21c20bf/d1.sql"` |
| `a9-verify-39f14f5` | `c8c5cee2-c78b-44d0-a2d5-6c9721a0ca1b` | 466,944 | a9-verify-39f14f5 | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 0000000d-0000…2c288573 | `wrangler d1 export a9-verify-39f14f5 --remote --output "$BACKUP_DIR/a9-verify-39f14f5/d1.sql"` |
| `a9mini-v17-candidate` | `a408ed6c-01b7-4786-9019-7dd64f49c242` | 17,756,160 | a9-v17-testnet-candidate | 入金决策非正常终态：ANOMALY=93；未结束宝箱：LOCKED=4，READY=1；未关闭质押意图：VERIFIED=1 | 00000096-0000…52ca8bfd | `wrangler d1 export a9mini-v17-candidate --remote --output "$BACKUP_DIR/a9mini-v17-candidate/d1.sql"` |

#### B2 · 旧生产/业务三主库（3 库；关键计数全 0 仍须先备份）

三库关键资金/订单/宝箱/质押计数为 0 且仅种子/迁移；仍须完整导出、还原、计数与对账后，待旧服务退役/授权才可谈删除。

| 库名 | UUID | 大小(bytes) | 绑定 Worker | 在途/未结 flags | 当前书签（读取时点，截断） | 计划导出命令（仅计划，不执行） |
|---|---|---:|---|---|---|---|
| `a9-v174-c-business` | `a04d2aac-1f33-4a88-a6b1-2d0ea491acdf` | 1,261,568 | a9-v174-c-business | — | 0000000b-0000…19286442 | `wrangler d1 export a9-v174-c-business --remote --output "$BACKUP_DIR/a9-v174-c-business/d1.sql"` |
| `a9-v174-c-prod` | `20288a31-b8b6-4ea7-a6f3-1b789d37bacf` | 1,261,568 | a9-v174-c-api-prod | — | 0000000d-0000…f0b10b1c | `wrangler d1 export a9-v174-c-prod --remote --output "$BACKUP_DIR/a9-v174-c-prod/d1.sql"` |
| `a9mini-v15-prod` | `a4bb4edf-1f3c-44a2-94d7-ec73aac60bcd` | 1,253,376 | a9mini-v15-worker-production | — | 0000004d-0000…e18679cd | `wrangler d1 export a9mini-v15-prod --remote --output "$BACKUP_DIR/a9mini-v15-prod/d1.sql"` |

#### B3 · 其余无 flags 的 backup-required 测试/恢复/会话库（9 库）

当前关键聚合无 flags（部分 root 关键表 0，但各有会话/限流/审计/恢复数据或绑定）；重要：a9-v174-c-recovery-late 与 a9-v174-c-restore 已归入 B1，说明恢复副本不能默认视为空库。

| 库名 | UUID | 大小(bytes) | 绑定 Worker | 在途/未结 flags | 当前书签（读取时点，截断） | 计划导出命令（仅计划，不执行） |
|---|---|---:|---|---|---|---|
| `a9-account-t13-719ed5c` | `c0fd3a2a-e7e4-4c50-98d0-4bfd785d2d5e` | 1,261,568 | a9-account-t13-719ed5c | — | 00000013-0000…5b2045dc | `wrangler d1 export a9-account-t13-719ed5c --remote --output "$BACKUP_DIR/a9-account-t13-719ed5c/d1.sql"` |
| `a9-bronze-testnet-sessions` | `edd0530e-8c41-4e77-a907-b893c8bfbdf7` | 1,261,568 | a9-bronze-testnet-gateway | — | 00000007-0000…e1babbde | `wrangler d1 export a9-bronze-testnet-sessions --remote --output "$BACKUP_DIR/a9-bronze-testnet-sessions/d1.sql"` |
| `a9-isolated-c3f6381` | `a698f65a-ae46-4567-95d9-fbf5d4ead48d` | 1,253,376 | a9-isolated-c3f6381 | — | 00000006-0000…4d32aba7 | `wrangler d1 export a9-isolated-c3f6381 --remote --output "$BACKUP_DIR/a9-isolated-c3f6381/d1.sql"` |
| `a9-qa-f7dcef9-empty` | `ccc22581-ed68-43ae-aff2-d2ba36a6e1f8` | 1,253,376 | a9-qa-f7dcef9 | — | 00000009-0000…47b3f8d8 | `wrangler d1 export a9-qa-f7dcef9-empty --remote --output "$BACKUP_DIR/a9-qa-f7dcef9-empty/d1.sql"` |
| `a9-qa-silver-r5-20261211-8d6c4b2f` | `31670814-7b82-4e04-b8e9-f1b8ee155d82` | 1,331,200 | a9-qa-pilot-mac-8d6c4b2f | — | 00000006-0000…89321798 | `wrangler d1 export a9-qa-silver-r5-20261211-8d6c4b2f --remote --output "$BACKUP_DIR/a9-qa-silver-r5-20261211-8d6c4b2f/d1.sql"` |
| `a9-readonly-20261212-62e4e24` | `37822eec-1e1b-4659-825a-f88c17b3404a` | 1,261,568 | a9-readonly-20261212-62e4e24 | — | 00000061-0000…0c112b9f | `wrangler d1 export a9-readonly-20261212-62e4e24 --remote --output "$BACKUP_DIR/a9-readonly-20261212-62e4e24/d1.sql"` |
| `a9-v174-c-phone-auth-test` | `4e428117-7cc8-45b6-9728-b27da3f89b57` | 1,261,568 | a9-v174-c-phone | — | 00000025-0000…7b3d5036 | `wrangler d1 export a9-v174-c-phone-auth-test --remote --output "$BACKUP_DIR/a9-v174-c-phone-auth-test/d1.sql"` |
| `a9-v174-c-test` | `0b908874-552d-4029-9715-388d3c083be4` | 1,286,144 | a9-v174-c-account、a9-v174-c-check | — | 0000002e-0000…cf324e56 | `wrangler d1 export a9-v174-c-test --remote --output "$BACKUP_DIR/a9-v174-c-test/d1.sql"` |
| `a9-verify-fbfeb35` | `578dd159-ac1c-4495-a175-884be5a188be` | 1,253,376 | a9-verify-fbfeb35 | — | 00000028-0000…5e77982c | `wrangler d1 export a9-verify-fbfeb35 --remote --output "$BACKUP_DIR/a9-verify-fbfeb35/d1.sql"` |

#### B4 · 删除前置备份：clean-first 旧测试/演练/暂存/空壳库（16 库）

这些库仅作为无已知当前依赖的清理候选，但本轮未做关键计数（8 个旧 schema 可能不适用当前口径）；在授权删除前必须逐库备份回执；备份窗口同时补实际结构计数/对账并核对在途责任。任何未备份/未核对库不得删。

| 库名 | UUID | 大小(bytes) | 绑定 Worker | 在途/未结 flags | 当前书签（读取时点，截断） | 计划导出命令（仅计划，不执行） |
|---|---|---:|---|---|---|---|
| `a9-cards-t26-1585e19` | `fb04fa9d-0a2e-44f3-adbf-1e90903646b2` | 1,896,448 | — | — | 00000004-0000…54484c1f | `wrangler d1 export a9-cards-t26-1585e19 --remote --output "$BACKUP_DIR/a9-cards-t26-1585e19/d1.sql"` |
| `a9-drill` | `035c6db5-076b-4e04-b95f-d70731839eca` | 217,088 | — | — | 0000000d-0000…d6947004 | `wrangler d1 export a9-drill --remote --output "$BACKUP_DIR/a9-drill/d1.sql"` |
| `a9-fast-t31` | `fdb0f0b4-33a1-4d2a-93e6-1b164ca42d03` | 1,261,568 | — | — | 00000005-0000…3aaf2f0e | `wrangler d1 export a9-fast-t31 --remote --output "$BACKUP_DIR/a9-fast-t31/d1.sql"` |
| `a9-mainnet` | `39fca8d8-6ade-450e-91ac-0de4bed85fea` | 12,288 | — | — | 0000002f-0000…58bd5e1c | `wrangler d1 export a9-mainnet --remote --output "$BACKUP_DIR/a9-mainnet/d1.sql"` |
| `a9-order-t15-2081e5a` | `605ac663-4794-4487-97a1-d9d302c2bc0c` | 1,261,568 | — | — | 00000007-0000…1dcab57a | `wrangler d1 export a9-order-t15-2081e5a --remote --output "$BACKUP_DIR/a9-order-t15-2081e5a/d1.sql"` |
| `a9-order-t21-6d398e2` | `7d32e57a-d2e0-4628-82b8-0d5c5ee12fbc` | 1,261,568 | — | — | 00000008-0000…7901e235 | `wrangler d1 export a9-order-t21-6d398e2 --remote --output "$BACKUP_DIR/a9-order-t21-6d398e2/d1.sql"` |
| `a9-staging-79da8be` | `58e2fb7f-782d-48d7-9cae-12191d31ce98` | 929,792 | — | — | 0000000c-0000…bf36d055 | `wrangler d1 export a9-staging-79da8be --remote --output "$BACKUP_DIR/a9-staging-79da8be/d1.sql"` |
| `a9-staging-app-79da8be` | `bb0ac092-fe0c-4b58-ae58-96ccd638bb44` | 1,277,952 | — | — | 00000038-0000…c3aec580 | `wrangler d1 export a9-staging-app-79da8be --remote --output "$BACKUP_DIR/a9-staging-app-79da8be/d1.sql"` |
| `a9-testnet` | `a1453e38-3ba4-4149-a417-28974358e4a5` | 364,544 | — | — | 0000000e-0000…0c87beee | `wrangler d1 export a9-testnet --remote --output "$BACKUP_DIR/a9-testnet/d1.sql"` |
| `a9-testnet-run2` | `0d61caf7-583c-420c-8123-178ec13d4611` | 376,832 | — | — | 0000000d-0000…aac69e58 | `wrangler d1 export a9-testnet-run2 --remote --output "$BACKUP_DIR/a9-testnet-run2/d1.sql"` |
| `a9-testnet-run5` | `fd5dcbcb-6673-4b91-a4a8-654f3f8f6142` | 376,832 | — | — | 0000000b-0000…c7c96ffd | `wrangler d1 export a9-testnet-run5 --remote --output "$BACKUP_DIR/a9-testnet-run5/d1.sql"` |
| `a9-testnet-run6` | `a131f9b3-9ca4-4a15-b966-8b8abd0078d5` | 466,944 | — | — | 0000001c-0000…8149654b | `wrangler d1 export a9-testnet-run6 --remote --output "$BACKUP_DIR/a9-testnet-run6/d1.sql"` |
| `a9-testnet-v12` | `229e7ac6-e4ea-4902-9ef4-a677acbaa1d2` | 405,504 | — | — | 0000000b-0000…488e73fe | `wrangler d1 export a9-testnet-v12 --remote --output "$BACKUP_DIR/a9-testnet-v12/d1.sql"` |
| `a9-testnet-v12b` | `94cde6de-f111-4473-b57b-062a01c9615b` | 417,792 | — | — | 0000000e-0000…6e271fc1 | `wrangler d1 export a9-testnet-v12b --remote --output "$BACKUP_DIR/a9-testnet-v12b/d1.sql"` |
| `a9-testnet-v12c` | `9889570a-d134-44bc-8161-02b7e22f8db6` | 520,192 | — | — | 0000002f-0000…4583f308 | `wrangler d1 export a9-testnet-v12c --remote --output "$BACKUP_DIR/a9-testnet-v12c/d1.sql"` |
| `a9-v17-testnet-candidate` | `41cff95f-9c75-494d-b7bf-0af0c8304bd0` | 516,096 | — | — | 0000001f-0000…495fae69 | `wrangler d1 export a9-v17-testnet-candidate --remote --output "$BACKUP_DIR/a9-v17-testnet-candidate/d1.sql"` |

> 表中书签为**截断展示**（前/尾）；完整 39 个旧库书签见 `release-evidence/cloudflare-20261219/backup-authorization-list.json` 各库 `timeTravel.bookmark` 与原始快照 `resources[].timeTravel`。书签仅代表读取时刻，**不是备份**；备份窗口必须重新读取记录。

### 4.4 新生产 D1 `a9-v175-prod-ledger`：不导出数据；是否需要结构基线备份？

- **结论：本轮不备份、不导出，也不建议为“清理”做数据导出。** 它是 keep，永不参与删除；当前只有初始化种子（budget 6、batch caps 6、promo quotas 18、transparency 1）与 1 条迁移登记，**没有任何旧业务/用户数据**；“不导入旧账”已遵守。即使不导出数据，也不存在“删除前要恢复旧账”的问题。
- **已留结构/种子证据**：本轮只读确认 UUID `9fecb9bb-06ae-4662-a7c7-d8f15fd019c0`、78 张业务表 + `d1_migrations` + `_cf_KV`、迁移仅 `0001_a9_v175_bootstrap.sql`（`applied_at=2026-12-18 12:18:07`）、种子 6/6/18/1、文件大小 1,261,568、Time Travel 书签 `00000012-00000000-00005146-34ad89f5389eccb66c3a7f0766c91694`；首迁移源文件 `backend/db/release/0001_a9_v175_bootstrap.sql`（58,022B，SHA-256 `b66a2d70f6beaccc4f5bb64a556c67c698bcb1ef384f05615fa49fdac705a586`）已入库，可由它重建空库结构；**不要重跑迁移到现有库**。
- **如业主要求灾难恢复归档**：可在单独授权的备份窗口做“仅结构/种子基线”归档：记录 `sqlite_master` 结构哈希/78 表、`d1_migrations`、种子计数、书签、时间/操作人；`wrangler d1 export` **不支持纯 schema-only**，会包含种子数据行（无用户数据），若执行也应导出到仓库外受控目录、记 SHA-256、隔离还原校验，且不提交。**本轮未执行、未生成该归档；不导出也满足本轮“保护新库”要求。**

### 4.5 非 D1 状态资源的备份前置（若未来批准删除）

工具对 `queue`、`kv-namespace`、`durable-object-namespace` 同样要求可验证备份回执；Wrangler 现有只读能力不足，**以下不列入本轮可批准删除**：

| 资源 | cleanupId | 为什么当前不能删 | 后续需单独授权/设计的动作 |
|---|---|---|---|
| KV `a9-c-lab-shop-signer-tunnel` | `kv-namespace:057797a9a7f14989a4791f47efcd0e4c` | 未读取任何键值；Wrangler 白名单不含 `kv key list/get`，无法形成“还原验证”回执 | 先停/删绑定 `a9-c-lab-shop-signer`；另授权导出键值/确认可弃并留档；确认后另批删除 |
| Queue `a9-c-lab-jobs` | `queue:502497af594d4c009f0a462dc316b359` | 生产者/消费者仍存在；**消息积压/正文不可由 Wrangler 读取**，无法验证空队列或备份消息 | 先停/删 `a9-c-lab-executor`、`consumer`、`telemetry` 等；控制台确认无积压/在途消息并记录；另批授权删除 |
| Queue `a9-c-lab-dlq` | `queue:020ea4c0318a4c1889b8b32c94894ad4` | unknown；可能含失败任务消息，Wrangler 不可读 | 保留；控制台查看积压/内容后由业主决定处置 |
| DO `CHECKS`/`LoginCheck` | `durable-object-namespace:05039a3c54324b40a1b8d2d70e6764bc` | unknown；绑定 `a9-login-7b2cb32`；无 Wrangler 备份/删除命令 | 保留；控制台/API 单独评估存储/删除；先处理 Worker 绑定 |
| R2 `quest-assets`、`quest-assets-dev` | `r2-bucket:quest-assets`、`r2-bucket:quest-assets-dev` | 归属未证实；不在 A9 范围；未读取对象 | 保留；业主确认归属前不纳入任何清理 |

> 因此，虽然清理计划中 Queue/KV（2 个）在 `clean-after-switch` 类中会被列出，**它们当前不能获批删除**；需先完成上表前置与单独授权。C1b 的表格/授权清单不把它们列为可执行项。

### 4.6 备份授权建议（请业主确认）

1. 批准 **B1（11 库）+ B2（3 库）** 优先窗口（最紧急；含全部在途/未结与旧业务库）；
2. 批准 **B3（9 库）** 同窗口或紧随其后；
3. 批准 **B4（16 库）** 与 C0 删除前的备份（可同窗口；建议在 C0 删除授权前完成）；
4. 确认受控目录路径、操作人、是否加密/离机副本、保留期；确认是否同时授权 KV/队列/DLQ/DO 的独立内容备份方案（当前工具无此能力，需另设计/授权）；
5. 明确备份窗口前先停旧入口/Cron/旧 Runner 写入，并在切域/删除前补最终一致快照；否则“备份时点”之后的新写入会丢失。

## 5. 可直接审批的清理清单（仅清单；本轮未删除任何资源）

> **本轮未执行任何删除/停用/解绑/改绑；本清单不是删除授权。** 每批必须单独取得精确 `cleanupId` 白名单授权（`allowedResourceIds`），逐项只读复查 ID/版本/依赖后人工执行，删除后立即复查并记录。**禁止按名称前缀、通配符、正则或“全部 a9-*”批量操作；同名 Worker 与 Pages 必须带类型（如 `worker:a9-readonly-20261212-62e4e24` vs `pages-project:...`）。**

### 5.1 工具安全属性（本轮加强，不降低保护）

- `operations/cloudflare-cleanup.mjs` 仍为 **preview-only**：不 import `child_process`、不调用 Wrangler/Cloudflare、无真实执行器；传入 `--execute/--apply/--delete/--force/--yes` 等立即非零退出且不读盘点；`runAuthorizedCleanup` 只用测试注入 fake runner。
- 精确 ID 白名单/门禁：`--ids` 与授权文件只接受完整精确清理 ID（或全局唯一裸真实 ID）；前缀/通配符/未知/歧义/受保护/非 A9/unknown/仅旧基线项全部拒绝；缺授权/审批人/过期/缺备份回执/哈希非法/未来时间/`restoreVerified!==true`/回执过期一律在 runner 调用前拒绝。
- **本轮新增**：D1 资源现在是 23/23 只读计数/旧 schema 行数，带 `inFlightFlags`；清理计划每项显示 `inFlightFlags`/当前书签及 blockers；**`evaluateExecutionGate` 对任何 `inFlightFlags` 非空的 D1 直接抛 `IN_FLIGHT_UNRESOLVED`（即使授权/回执表面齐全）— 必须先人工清零/确认并重新盘点（或旧 schema 完成实际口径核对并记录结论）**。`--check-gate` 只校验，不执行。
- 当前真实盘点预览结果：**85 个工具候选** = clean-first 23 + backup-required 23 + clean-after-switch 39；其中 **41 项需备份回执**（39 D1 + 1 Queue + 1 KV；后两者当前不可能形成回执→实际不可删）；**11 个 D1 带 in-flight flags 会被门禁拒绝**；5 项手工 deferred（4 旧路由 + 1 虚拟端点）；unknown 8、keep 14、forbidden 120 不在删除目标。
- 快照/证据哈希：`output/cloudflare-cleanup-plan-20261219.json`（gitignored，工具预览 JSON）；运行 `node operations/cloudflare-cleanup.mjs --inventory output/cloudflare-inventory-20261219.json` 只打印计划（未执行）。

### 5.2 建议删除批次（每批单独授权；依赖顺序不得倒置）

| 批次 | 授权时点 | 范围（精确清单见下） | 前置门禁 |
|---|---|---|---|
| **C0** | **现在即可先审批**（在 B4 备份回执之后） | 23 项 clean-first：16 个旧测试/演练/暂存/空壳 D1 + `worker:a9-testmeta-c3f6381` + 6 个仅 pages.dev 旧 Pages | 16 D1 的 B4 备份回执/还原/对账完成（含 `a9-mainnet` 空壳也先备份）；逐 ID 授权；删前只读复查 ID/UUID/部署版本；Worker 无绑定/无 secret；Pages 归档部署记录。失败即停 |
| **C1a** | **必须等**：真实主网五步完成+真实地址/私有配置/预检通过+新 Worker/Pages 关闭态部署验收+切域稳定 | `worker:a9-official-web`、`worker:a9mini-v15-worker-production`、`pages-project:a9-mini-app` + 控制台人工：route `488d85cd…`（a9.lat/*）、route `6270820b…`（www.a9.lat/*） | **最高谨慎**：控制台核对实际绑定（CD-01：`fuse-protocol` 可能仍服务 a9.lat/www）；新站已在 `app.a9.lat` 同等提供 `a9.json`（SHA 一致）与图标（SHA 一致）；旧部署 `354d924d-99f5-440c-b024-31e3fa1b2ef2` 已归档；旧目标观察稳定且另有授权；未确认前不删任何一方 |
| **C1b** | 同上；`test.a9.lat` 退役在新站切稳后 | 11 个 c-lab Worker（`api`、`consumer`、`executor`、`observer`、`pulse31`、`readback`、`receiver`、`runner`、`shop-signer`、`telemetry`、`watch`）、`pages-project:a9-pulse-mini-t16-c4d7d40`；控制台人工：2 条 test route、虚拟端点 `https://test.a9.lat/` | 先停/删消费侧与依赖方（executor/consumer/telemetry、pulse31、watch 等）再删被依赖的 runner/observer/shop-signer/readback/receiver 等；核对并停旧 Cron（控制台）；Queue/KV 当前不删（§4.5）；D1 c-lab-ledger/sessions/alerts 按 B1 备份、在途清零后另批（C2）；路由实际 ID 控制台核对 |
| **C1c** | 同上 | 10 个旧 v174 Worker：`a9-v174-c-account/api-prod/business/check/mini/phone/private-mini/private-web/read/web` | 先删/停前端与被依赖方（mini/web→read；private-mini/private-web→api-prod；account/check→v174-c-test；phone→phone 两库）；绑定 D1 按 B1/B3 备份、核对（recovery-late/restore 有 flags）后另批 C2 |
| **C1d** | 同上 | `worker:a9-v17-testnet-candidate`、`pages-project:a9-v17-testnet-candidate` | 绑定 `a9mini-v17-candidate` 有 ANOMALY=93、未结束宝箱 5、VERIFIED 质押 1、且文件仍在增长（§2.1）；先备份 B1、人工核对/清零并重新盘点后再授权；未核清则连 Worker/Pages 也保留 |
| **C1e** | 同上（或业主同意提前按 C0 同窗口，需单独授权） | 8 个旧 verify/QA/readonly/isolated/account Worker：`a9-account-t13-719ed5c`、`a9-isolated-c3f6381`、`a9-qa-f7dcef9`、`a9-qa-pilot-mac-8d6c4b2f`、`a9-readonly-20261212-62e4e24`、`a9-verify-21c20bf`、`a9-verify-39f14f5`、`a9-verify-fbfeb35` | 各自绑定 D1 先按 B1/B3 备份并在途清零（含 verify 两库旧 schema 按实际表核对）；无当前线上域名依赖但仍需逐 ID 授权与复查 |
| **C2** | **必须等**：B1/B2/B3 备份回执+在途/未结责任核清+旧绑定 Worker 停用/删除+旧线上依赖切换稳定 | 23 个 backup-required D1（见下 C2 表；当前 **11 个带 flags 被门禁拒绝**，仅 12 个无 flags 仍需等旧服务退役/授权） | 每个 D1 独立回执；旧 Worker 已停止写入并删除/改绑；在途清零并重新盘点；**每库单独授权**，不得把“已备份”当“可删”；当前不建议批准 C2 任何一项，直到相应 flags 清零 |
| **保留/不删** | — | keep 14 + unknown 8 + bronze 组（含 gateway/bronze-web、2 D1、route/domain/endpoint）+ Queue/KV/DLQ/DO + 非 A9 全部 | 见 §3.2、§3.3、§4.5 |

> **切域前不得开始 C1；`test.a9.lat` 退役在切域稳定后；`a9-mini-app` 必须在 `app.a9.lat` 新站验收通过后才能删；D1 在绑定 Worker 停用/删除且回执/责任齐全前不得删。**

> C0、C1、C2 的逐项精确表见 §5.5。

### 5.3 清理授权与门禁格式（仅为格式示意；本轮无真实授权/回执）

- **先备份，再授权删除**：每个批次单独一份授权，`allowedResourceIds` 必须逐项列完整 `cleanupId`（如 `d1:<uuid>`、`worker:<name>`、`pages-project:<name>`），`approvedBy` 与未过期的 `expiresAt` 必填；**不得包含通配符/前缀/未列入/受保护/非 A9/unknown 项**。授权文件与备份回执分开；实际删除由人工按精确 ID 执行并记录。工具 `--check-gate` 仅校验，不执行。

```json
// 授权文件（占位示意，不是真实授权；本轮未创建）
{ "allowedResourceIds": ["d1:<精确 UUID>", "worker:<精确名称>", "pages-project:<精确名称>"], "approvedBy": "业主（占位）", "expiresAt": "2026-12-20T00:00:00Z" }
```

```json
// 备份回执（占位示意，不是真实回执；本轮无任何真实回执）
{ "receipts": { "d1:<精确 UUID>": { "sha256": "<导出文件真实 64 位 SHA-256>", "backedUpAt": "2026-12-19T04:00:00Z", "restoreVerified": true } } }
```

```sh
# 仅预览（不调用 Wrangler、不执行；本轮已运行）：85 个候选；11 个带 in-flight flags
node operations/cloudflare-cleanup.mjs --inventory output/cloudflare-inventory-20261219.json
# 只预览某批/某个精确 ID（仍不执行）
node operations/cloudflare-cleanup.mjs --inventory output/cloudflare-inventory-20261219.json --phase clean-first
node operations/cloudflare-cleanup.mjs --inventory output/cloudflare-inventory-20261219.json --ids d1:fdb0f0b4-33a1-4d2a-93e6-1b164ca42d03
# 门禁自检（仅在业主已给真实授权+真实回执后；仍不执行；本轮不能通过，因无真实文件）
node operations/cloudflare-cleanup.mjs --inventory output/cloudflare-inventory-20261219.json \
  --ids d1:fdb0f0b4-33a1-4d2a-93e6-1b164ca42d03 --check-gate \
  --authorization-file "$CONTROLLED_DIR/auth.json" --backup-receipt "$CONTROLLED_DIR/receipt.json"
# 在途/未结库会被 IN_FLIGHT_UNRESOLVED 拒绝（即使给了 surface 授权/回执）；必须先清零、重新盘点，再核对
```

- **C0 建议执行顺序**：先做 B4 备份并核对回执（16 D1）→ 取得 C0 精确 ID 授权 → 逐项只读复查 UUID/Worker/Pages 部署 → 删除 16 D1 → 归档并删除 `worker:a9-testmeta-c3f6381` → 归档部署记录后删除 6 个 Pages；每步失败即停。
- 其余批次内部顺序：Worker 先处理依赖方/消费侧，再处理被依赖方；同批 Queue/KV 暂缓（§4.5）；D1 最后（C2，按各自绑定 Worker 删除/停用之后）。

### 5.4 删除前检查、不可逆部分与恢复能力

**逐项删除前（人工）**：
1. 只读复查目标仍存在且 ID/名称/UUID/最新部署未变：`d1 info <name> --json`（UUID 必须匹配）、`deployments status --name <worker> --json`、`pages deployment list --project-name <pages> --json`、`queues info`、`kv namespace list`、`r2 bucket list`；重取 Time Travel 书签。
2. **控制台核对**（Wrangler 不可枚举）：目标 Worker 的 Cron/Triggers、routes、自定义域、service 绑定、Durable Object、外部调用方/旧 Runner；`a9.lat`/`www.a9.lat` 的实际自定义域绑定（CD-01）。有 Cron 必须先停用；有 DO 必须先处理；有 service 被依赖的先删依赖方；有旧路由先改绑/解绑并保留旧目标记录。
3. 核对备份回执有效（sha256、backedUpAt、restoreVerified）；核对在途/未结 flags 已清零/人工确认并重新盘点；C0 的 clean-first D1 在删除前也必须已做实际计数/对账并留档。
4. 取得该批精确 ID 授权并在过期前执行；归档删除前版本/部署/路由/绑定/环境信息；若仍有写入，切换前补最终一致快照。任何未满足 → 保留并记录，不删。

**删除后**：逐项只读确认不存在（`d1 list`、`deployments status`、`pages project list`、`queues list`、`kv namespace list`、`r2 bucket list`）；控制台确认 route/自定义域/Cron 不再指向旧目标；记录操作人/时间/授权单/回执 SHA/复查结果；失败立即停后续。**不立即清空备份**，按保留期离线保管。

| 类型 | 不可逆部分 | 恢复能力/条件 |
|---|---|---|
| D1 | `wrangler d1 delete` 后数据库实例及其数据不可直接恢复；Time Travel 仅服务端保留窗口内且删除后是否可用不可假定 | 仅能靠**删除前备份**新建库并导入、按原 UUID/名称重建需另行配置；重建后重新绑定 Worker 并验证；旧库数据以备份 SHA 为准 |
| Worker | 删除后当前部署/版本历史不可用（代码可由源码重建，历史环境变量/secret 值不在仓库） | 源码+归档部署/配置可重建；密钥需重新注入；但路由/自定义域/服务绑定需重配并可能中断；旧目标保留期结束前不要删 |
| Pages 项目 | 项目与全部部署记录删除；`a9-mini-app` 删除后 `a9.json`/图标立即不可用（若新站尚未接管） | 可从归档构建产物/源码重建项目；旧部署 ID 需已归档；**必须先验证新站提供 metadata/图标** |
| Queue/KV | 消息与键值若未单独导出/确认则永久丢失 | 当前工具无内容备份；不批准删除；先另行授权导出/控制台核对 |
| DO | 存储对象无 Wrangler 备份/删除命令；删除后存储丢失 | 当前 unknown；保留，单独控制台/API 评估 |
| Route/自定义域/端点 | 删除/改绑记录后需手动重建；域名本身保留时不会丢域名所有权 | 切换前记录实际目标（含 CD-01），按域回退；不要删除 zone/NS/域名本身 |
| Cron/Webhook/告警 | 配置丢失需重建并重新验证送达 | 控制台/Telegram 侧重新配置；本轮未改；迁移另授权 |

**停止条件**：备份失败/哈希不符/还原失败/未结或计数不可用未清零/依赖未解除/授权或回执缺失/发现目标含非 A9 或范围外资源/控制台记录与清单不符 → 立即停止该项及后续，保留资源并记录。

### 5.5 C0、C1、C2 精确清理清单（表格）

#### C0 · 先清理：无已知当前依赖的已备份旧测试资源（23 项：16 D1 + 1 Worker + 6 Pages）

只有在本批所有 D1 备份回执/隔离还原/对账齐全，且逐 ID 授权后才可执行；建议先执行 D1 备份（B4）→ 授权删除 C0。需逐项删除前只读复查 ID/UUID/部署版本；任何前置失败即停。D1 删除不可逆（依赖备份重建），Worker/Pages 删除后原部署记录需靠归档/源码重建。

| # | cleanupId | 类型 | 名称 | 需备份回执/依赖 |
|---:|---|---|---|---|
| 1 | `d1:fb04fa9d-0a2e-44f3-adbf-1e90903646b2` | d1 | `a9-cards-t26-1585e19` | 是（先备份回执；在途清零；另批授权） |
| 2 | `d1:035c6db5-076b-4e04-b95f-d70731839eca` | d1 | `a9-drill` | 是（先备份回执；在途清零；另批授权） |
| 3 | `d1:fdb0f0b4-33a1-4d2a-93e6-1b164ca42d03` | d1 | `a9-fast-t31` | 是（先备份回执；在途清零；另批授权） |
| 4 | `d1:39fca8d8-6ade-450e-91ac-0de4bed85fea` | d1 | `a9-mainnet` | 是（先备份回执；在途清零；另批授权） |
| 5 | `d1:605ac663-4794-4487-97a1-d9d302c2bc0c` | d1 | `a9-order-t15-2081e5a` | 是（先备份回执；在途清零；另批授权） |
| 6 | `d1:7d32e57a-d2e0-4628-82b8-0d5c5ee12fbc` | d1 | `a9-order-t21-6d398e2` | 是（先备份回执；在途清零；另批授权） |
| 7 | `d1:58e2fb7f-782d-48d7-9cae-12191d31ce98` | d1 | `a9-staging-79da8be` | 是（先备份回执；在途清零；另批授权） |
| 8 | `d1:bb0ac092-fe0c-4b58-ae58-96ccd638bb44` | d1 | `a9-staging-app-79da8be` | 是（先备份回执；在途清零；另批授权） |
| 9 | `d1:a1453e38-3ba4-4149-a417-28974358e4a5` | d1 | `a9-testnet` | 是（先备份回执；在途清零；另批授权） |
| 10 | `d1:0d61caf7-583c-420c-8123-178ec13d4611` | d1 | `a9-testnet-run2` | 是（先备份回执；在途清零；另批授权） |
| 11 | `d1:fd5dcbcb-6673-4b91-a4a8-654f3f8f6142` | d1 | `a9-testnet-run5` | 是（先备份回执；在途清零；另批授权） |
| 12 | `d1:a131f9b3-9ca4-4a15-b966-8b8abd0078d5` | d1 | `a9-testnet-run6` | 是（先备份回执；在途清零；另批授权） |
| 13 | `d1:229e7ac6-e4ea-4902-9ef4-a677acbaa1d2` | d1 | `a9-testnet-v12` | 是（先备份回执；在途清零；另批授权） |
| 14 | `d1:94cde6de-f111-4473-b57b-062a01c9615b` | d1 | `a9-testnet-v12b` | 是（先备份回执；在途清零；另批授权） |
| 15 | `d1:9889570a-d134-44bc-8161-02b7e22f8db6` | d1 | `a9-testnet-v12c` | 是（先备份回执；在途清零；另批授权） |
| 16 | `d1:41cff95f-9c75-494d-b7bf-0af0c8304bd0` | d1 | `a9-v17-testnet-candidate` | 是（先备份回执；在途清零；另批授权） |
| 17 | `worker:a9-testmeta-c3f6381` | worker | `a9-testmeta-c3f6381` | 否（删除前归档部署/版本/源码） |
| 18 | `pages-project:a9-arena-review-7f29` | pages-project | `a9-arena-review-7f29` | 否（删除前归档部署/版本/源码） |
| 19 | `pages-project:a9-pulse-web-t16-c4d7d40` | pages-project | `a9-pulse-web-t16-c4d7d40` | 否（删除前归档部署/版本/源码） |
| 20 | `pages-project:a9-readonly-20261212-62e4e24` | pages-project | `a9-readonly-20261212-62e4e24` | 否（删除前归档部署/版本/源码） |
| 21 | `pages-project:a9-testnet-t27-3e9e032` | pages-project | `a9-testnet-t27-3e9e032` | 否（删除前归档部署/版本/源码） |
| 22 | `pages-project:a9-v174-c-test` | pages-project | `a9-v174-c-test` | 否（删除前归档部署/版本/源码） |
| 23 | `pages-project:a9-verify-fbfeb35` | pages-project | `a9-verify-fbfeb35` | 否（删除前归档部署/版本/源码） |

#### C1a · 切域稳定后（最高谨慎）：旧线上入口/旧 API/旧 app Pages（3 个可执行资源 + 2 条旧路由需控制台）

仅当真实主网部署完成、新 Worker/Pages 先以关闭态部署并验收、api.a9.lat → a9.lat → www.a9.lat → app.a9.lat 逐域切换稳定，且新站同等提供 https://app.a9.lat/a9.json（200，内容/url 正确）与 /assets/token/a9-token-2048.png（200，SHA 一致）并归档旧部署 354d924d-99f5-440c-b024-31e3fa1b2ef2 后，才可获授权删除。两条旧路由须在控制台核对当前 ID 后解绑/删除（本工具不生成自动删除命令）；域名 a9.lat/www.a9.lat/api.a9.lat 永不删除，仅改绑。

| # | cleanupId | 类型 | 名称 | 需备份回执/依赖 |
|---:|---|---|---|---|
| 1 | `worker:a9-official-web` | worker | `a9-official-web` | 否（删除前归档部署/版本/源码） |
| 2 | `worker:a9mini-v15-worker-production` | worker | `a9mini-v15-worker-production` | 否（删除前归档部署/版本/源码） |
| 3 | `pages-project:a9-mini-app` | pages-project | `a9-mini-app` | 否（删除前归档部署/版本/源码） |
| 4 | `worker-route:488d85cd12d54e218ec8bf7255cdaaf9` | worker-route | `a9.lat/*` | 控制台人工项（工具不自动生成命令） |
| 5 | `worker-route:6270820bee9e423f86d196e7ef2c57fb` | worker-route | `www.a9.lat/*` | 控制台人工项（工具不自动生成命令） |

#### C1b · test.a9.lat 退役：旧 c-lab 测试集群（11 Worker + 1 Pages + 2 条旧 test 路由 + 虚拟端点；Queue/KV 暂不可删）

随 test.a9.lat 退役；先核对并停用旧路由/Cron（Cron 需控制台），停/删依赖方与生产消费侧（executor、consumer、telemetry 等），再删被依赖 runner/observer/shop-signer/readback/receiver 等；Queue a9-c-lab-jobs 与 KV a9-c-lab-shop-signer-tunnel 在未另行完成内容备份/无积压及回执前不列入可批准删除；DLQ 为 unknown 保留。D1 a9-c-lab-ledger/sessions/alerts 必须按 B1 备份、在途清零并另获授权后才删。

| # | cleanupId | 类型 | 名称 | 需备份回执/依赖 |
|---:|---|---|---|---|
| 1 | `worker:a9-c-lab-api` | worker | `a9-c-lab-api` | 否（删除前归档部署/版本/源码） |
| 2 | `worker:a9-c-lab-consumer` | worker | `a9-c-lab-consumer` | 否（删除前归档部署/版本/源码） |
| 3 | `worker:a9-c-lab-executor` | worker | `a9-c-lab-executor` | 否（删除前归档部署/版本/源码） |
| 4 | `worker:a9-c-lab-observer` | worker | `a9-c-lab-observer` | 否（删除前归档部署/版本/源码） |
| 5 | `worker:a9-c-lab-pulse31` | worker | `a9-c-lab-pulse31` | 否（删除前归档部署/版本/源码） |
| 6 | `worker:a9-c-lab-readback` | worker | `a9-c-lab-readback` | 否（删除前归档部署/版本/源码） |
| 7 | `worker:a9-c-lab-receiver` | worker | `a9-c-lab-receiver` | 否（删除前归档部署/版本/源码） |
| 8 | `worker:a9-c-lab-runner` | worker | `a9-c-lab-runner` | 否（删除前归档部署/版本/源码） |
| 9 | `worker:a9-c-lab-shop-signer` | worker | `a9-c-lab-shop-signer` | 否（删除前归档部署/版本/源码） |
| 10 | `worker:a9-c-lab-telemetry` | worker | `a9-c-lab-telemetry` | 否（删除前归档部署/版本/源码） |
| 11 | `worker:a9-c-lab-watch` | worker | `a9-c-lab-watch` | 否（删除前归档部署/版本/源码） |
| 12 | `pages-project:a9-pulse-mini-t16-c4d7d40` | pages-project | `a9-pulse-mini-t16-c4d7d40` | 否（删除前归档部署/版本/源码） |
| 13 | `worker-route:a90e9680b9f540c8ae837986588d3b64` | worker-route | `test.a9.lat/a9-testnet/*` | 控制台人工项（工具不自动生成命令） |
| 14 | `worker-route:0568adc5ff0743cb9deecf0ee9247afc` | worker-route | `test.a9.lat/api/*` | 控制台人工项（工具不自动生成命令） |
| 15 | `public-endpoint:https://test.a9.lat/` | public-endpoint | `https://test.a9.lat/` | 控制台人工项（工具不自动生成命令） |

#### C1c · 旧 v174 测试集群（10 个 Worker；旧 D1 按 B1/B3 备份后另批）

先删/停前端与被依赖方（mini/web → read；private-mini/private-web → api-prod；account/check → v174-c-test D1；phone → 两个 phone 库），再处理 api-prod/business/account/check/read/phone 等；旧 D1 a9-v174-c-* 全部按备份批次先备份、核对（recovery-late/restore 有在途 flags）后另获授权。

| # | cleanupId | 类型 | 名称 | 需备份回执/依赖 |
|---:|---|---|---|---|
| 1 | `worker:a9-v174-c-account` | worker | `a9-v174-c-account` | 否（删除前归档部署/版本/源码） |
| 2 | `worker:a9-v174-c-api-prod` | worker | `a9-v174-c-api-prod` | 否（删除前归档部署/版本/源码） |
| 3 | `worker:a9-v174-c-business` | worker | `a9-v174-c-business` | 否（删除前归档部署/版本/源码） |
| 4 | `worker:a9-v174-c-check` | worker | `a9-v174-c-check` | 否（删除前归档部署/版本/源码） |
| 5 | `worker:a9-v174-c-mini` | worker | `a9-v174-c-mini` | 否（删除前归档部署/版本/源码） |
| 6 | `worker:a9-v174-c-phone` | worker | `a9-v174-c-phone` | 否（删除前归档部署/版本/源码） |
| 7 | `worker:a9-v174-c-private-mini` | worker | `a9-v174-c-private-mini` | 否（删除前归档部署/版本/源码） |
| 8 | `worker:a9-v174-c-private-web` | worker | `a9-v174-c-private-web` | 否（删除前归档部署/版本/源码） |
| 9 | `worker:a9-v174-c-read` | worker | `a9-v174-c-read` | 否（删除前归档部署/版本/源码） |
| 10 | `worker:a9-v174-c-web` | worker | `a9-v174-c-web` | 否（删除前归档部署/版本/源码） |

#### C1d · 旧 v17 测试网候选（1 Worker + 1 Pages；D1 a9mini-v17-candidate 按 B1 先处理）

a9-v17-testnet-candidate 为旧候选页且是旧 candidate Worker 的 API/ton_proof 域；a9mini-v17-candidate 有 ANOMALY=93、未结束宝箱 5、VERIFIED 质押 1 等未结提示，必须先备份、人工核对责任并清零/留档，再另获授权删除；未知/未核清前保持保留。

| # | cleanupId | 类型 | 名称 | 需备份回执/依赖 |
|---:|---|---|---|---|
| 1 | `worker:a9-v17-testnet-candidate` | worker | `a9-v17-testnet-candidate` | 否（删除前归档部署/版本/源码） |
| 2 | `pages-project:a9-v17-testnet-candidate` | pages-project | `a9-v17-testnet-candidate` | 否（删除前归档部署/版本/源码） |

#### C1e · 旧 verify/QA/readonly/isolated/account 测试 Worker（8 个；绑定 D1 先行备份）

各自为旧验证/QA/账号/隔离测试面，无当前线上域名依赖；先备份其全部绑定 D1（含 schema 需按实际结构核对的 21c20bf/39f14f5 等）并核对在途/退款/未结，再按精确 ID 授权停/删。

| # | cleanupId | 类型 | 名称 | 需备份回执/依赖 |
|---:|---|---|---|---|
| 1 | `worker:a9-account-t13-719ed5c` | worker | `a9-account-t13-719ed5c` | 否（删除前归档部署/版本/源码） |
| 2 | `worker:a9-isolated-c3f6381` | worker | `a9-isolated-c3f6381` | 否（删除前归档部署/版本/源码） |
| 3 | `worker:a9-qa-f7dcef9` | worker | `a9-qa-f7dcef9` | 否（删除前归档部署/版本/源码） |
| 4 | `worker:a9-qa-pilot-mac-8d6c4b2f` | worker | `a9-qa-pilot-mac-8d6c4b2f` | 否（删除前归档部署/版本/源码） |
| 5 | `worker:a9-readonly-20261212-62e4e24` | worker | `a9-readonly-20261212-62e4e24` | 否（删除前归档部署/版本/源码） |
| 6 | `worker:a9-verify-21c20bf` | worker | `a9-verify-21c20bf` | 否（删除前归档部署/版本/源码） |
| 7 | `worker:a9-verify-39f14f5` | worker | `a9-verify-39f14f5` | 否（删除前归档部署/版本/源码） |
| 8 | `worker:a9-verify-fbfeb35` | worker | `a9-verify-fbfeb35` | 否（删除前归档部署/版本/源码） |

#### C2 · 备份完成 + 在途/未结责任核清 + 旧服务退役后：旧业务/状态 D1（23 库；当前 11 库带 flags，门禁拒绝删除）

这 23 个 D1 全部先按 B1/B2/B3 备份、隔离还原、对账；当前 11 库仍有在途/未结或旧 schema 计数不可用 flags（工具门禁 IN_FLIGHT_UNRESOLVED 直接拒绝），其余 12 库也必须在旧绑定 Worker 停用/删除、旧线上依赖切换稳定、备份回执有效并另获逐 ID 删除授权后才可删。任何未清零/未备份者保留。

| # | cleanupId | 库名 | 备份批 | 在途/未结 flags | 删除前置 |
|---:|---|---|---|---|---|
| 1 | `d1:1d84e595-f13d-4fef-9e66-67981566cea2` | `a9-bronze-testnet-main` | B1 | 在途/非终态订单：PENDING_PAYMENT=1 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 2 | `d1:bb8be000-e6db-48ba-8afc-1cf606d5ea98` | `a9-c-lab-alerts` | B1 | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 3 | `d1:540a3d77-0e4a-400e-9a99-a65f962db99d` | `a9-c-lab-ledger` | B1 | 入金决策非正常终态：ANOMALY=1；未关闭质押意图：VERIFIED=3 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 4 | `d1:e32a0ef2-4a21-44ee-8882-236810f8c887` | `a9-c-lab-sessions` | B1 | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 5 | `d1:eb390ee6-489a-472e-904a-2503041833e8` | `a9-testnet-v13` | B1 | presale_purchases 未 settled：decided=5，sending=1；含应退金额的 purchases：11；refund_receipts=0；refund_ledger 行数：3 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 6 | `d1:b2f59ca6-5fc4-4c64-9d58-47734d404c0f` | `a9-v174-c-phone-lab-test` | B1 | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 7 | `d1:5689e438-62bd-4742-8a7a-6d06eb7de454` | `a9-v174-c-recovery-late` | B1 | 在途/非终态订单：PENDING_PAYMENT=1；入金决策非正常终态：ANOMALY=1 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 8 | `d1:b2bf8136-8057-42eb-882c-c72953c310a0` | `a9-v174-c-restore` | B1 | 未结束宝箱：ACTIVE=1，LOCKED=3 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 9 | `d1:87b9892f-f038-4305-a20b-b1318d57e6a1` | `a9-verify-21c20bf` | B1 | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 10 | `d1:c8c5cee2-c78b-44d0-a2d5-6c9721a0ca1b` | `a9-verify-39f14f5` | B1 | 当前 schema 关键聚合不适用：已按实际表名只读 COUNT(*)，旧/特殊 schema 的业务语义须人工按实际表结构核对 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 11 | `d1:a408ed6c-01b7-4786-9019-7dd64f49c242` | `a9mini-v17-candidate` | B1 | 入金决策非正常终态：ANOMALY=93；未结束宝箱：LOCKED=4，READY=1；未关闭质押意图：VERIFIED=1 | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 12 | `d1:a04d2aac-1f33-4a88-a6b1-2d0ea491acdf` | `a9-v174-c-business` | B2 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 13 | `d1:20288a31-b8b6-4ea7-a6f3-1b789d37bacf` | `a9-v174-c-prod` | B2 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 14 | `d1:a4bb4edf-1f3c-44a2-94d7-ec73aac60bcd` | `a9mini-v15-prod` | B2 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 15 | `d1:c0fd3a2a-e7e4-4c50-98d0-4bfd785d2d5e` | `a9-account-t13-719ed5c` | B3 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 16 | `d1:edd0530e-8c41-4e77-a907-b893c8bfbdf7` | `a9-bronze-testnet-sessions` | B3 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 17 | `d1:a698f65a-ae46-4567-95d9-fbf5d4ead48d` | `a9-isolated-c3f6381` | B3 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 18 | `d1:ccc22581-ed68-43ae-aff2-d2ba36a6e1f8` | `a9-qa-f7dcef9-empty` | B3 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 19 | `d1:31670814-7b82-4e04-b8e9-f1b8ee155d82` | `a9-qa-silver-r5-20261211-8d6c4b2f` | B3 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 20 | `d1:37822eec-1e1b-4659-825a-f88c17b3404a` | `a9-readonly-20261212-62e4e24` | B3 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 21 | `d1:4e428117-7cc8-45b6-9728-b27da3f89b57` | `a9-v174-c-phone-auth-test` | B3 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 22 | `d1:0b908874-552d-4029-9715-388d3c083be4` | `a9-v174-c-test` | B3 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |
| 23 | `d1:578dd159-ac1c-4495-a175-884be5a188be` | `a9-verify-fbfeb35` | B3 | — | 备份回执 + flags 清零 + 旧绑定 Worker 退役 + 逐 ID 删除授权 |

## 6. 新生产环境准备（不在本轮执行；按 docs/76、86、88 与任务书 §6）

> 前置总闸：真实主网五步（部署 Master、铸币、永久弃权、部署 Controller、注资）已完成并 `receipt-verified`；`verify-v175-deployment --rpc` 通过；真实合约地址/真实回执写入私有配置并去掉 `REPLACE_AFTER_V175_*` 哨兵；`preflight --production`（closed 阶段）通过；本轮**这些均未发生**。

### 6.1 Pages/Worker 项目拆分（按 docs/86 §2.4 D-02 决策）

- **现状**：新 Worker `a9-v175-prod-api`、新 Pages `a9-v175-prod-web` 均未创建/未部署（只读探测确认）；只有 `a9-v175-status-20261218` 只读状态页存在（keep）；旧 `a9-mini-app` 仍托管 `app.a9.lat/a9.json` 与图标。
- **不能共用一个 Pages 项目同时部署 web 与 mini 交易包**：交易 web 与交易 mini 的 `_worker.js`/manifest/frame-ancestors 不同（docs/86 §2.4）。只读官网 ro-web/ro-mini 与交易包 tx-web/tx-mini 制品均已生成确定性清单（`release-evidence/v175-20261219/*.manifest.json`），但**未部署**。
- **待业主选二选一（不可默认执行）**：
  - **方案 A（推荐，清晰隔离）**：新增第二个 Pages 项目（建议名 `a9-v175-prod-mini`，名称/创建需单独授权）；`a9-v175-prod-web` 部署 web 只读/后续交易 web，`a9-v175-prod-mini` 部署 mini 只读/后续交易 mini；分别记录版本/部署 ID/回退版本。首次上线只放行只读包（ro-web/ro-mini），交易包 tx-web/tx-mini 另行授权并各自验收，不与只读包混在同一部署。
  - **方案 B（先只读 web）**：先只部署只读 web 到 `a9-v175-prod-web`；mini 暂缓或另立项目（后续仍需 A）；`app.a9.lat` 先保持旧 `a9-mini-app`，不切换，直至 mini/元数据托管方案验收。
- **关键**：无论 A/B，首次部署必须是关闭态（`A9_PUBLIC_READ_ONLY="1"`、两个支付批准与七个业务开关全 0、allowlist、白名单为空、Runner 心跳要求 1）且先不绑定正式域；先在 `*.pages.dev` / Worker 预览核对只读页面、`/api/health`、`/api/config`、HTTPS/CORS、ton_proof、共享限流；再谈切域。

### 6.2 新资源、绑定与配置清单（已锁定名称）

| 项目 | 计划/锁定值 | 说明 |
|---|---|---|
| Worker | `a9-v175-prod-api` | 新建；绑定 D1 `DB`；`workers_dev=false`（见 docs/76）；未部署 |
| 新 D1 | `a9-v175-prod-ledger`，UUID `9fecb9bb-06ae-4662-a7c7-d8f15fd019c0` | **已存在且 keep**；`database_id` 绑定到此真实 UUID；不重复创建/初始化/迁移；不导入旧数据；`migrations_dir="db/release"` |
| Pages（web） | `a9-v175-prod-web` | 新建；不复用 `a9-mini-app`/旧只读站/测试站；未部署 |
| Pages（mini，若方案 A） | `a9-v175-prod-mini`（建议名，待授权） | 新建第二个 Pages 项目；不得与 web 同一项目同一时刻混用 |
| Cron | `crons = ["*/1 * * * *"]` | 仅新 Worker；closed/只读阶段 `scheduled` 按代码跳过；旧 Worker 清理前必须在控制台核对/停用其 Cron |
| 其他云资源 | **不新建** Queue、KV、R2、Durable Object | 新业务队列在 D1 表；旧 Queue/KV/DO 不迁移、不复用；避免误删旧队列 |
| 环境变量（非密钥） | `A9_ENVIRONMENT=production`、`A9_PROTOCOL_VERSION=v17.5`、`A9_NETWORK=mainnet`、`A9_PUBLIC_READ_ONLY=1`、`A9_PILOT_MODE=allowlist`、`A9_WEB_CHECKOUT_APPROVED=0`、`A9_TELEGRAM_GRAM_CHECKOUT_APPROVED=0`、七个业务开关全 0、`A9_PUBLIC_ORIGIN=https://app.a9.lat`、`A9_API_ORIGIN=https://api.a9.lat`、`A9_TON_PROOF_DOMAINS=app.a9.lat,a9.lat,www.a9.lat`、`A9_ALLOWED_ORIGINS=https://app.a9.lat,https://a9.lat,https://www.a9.lat`、真实 v17.5 合约地址（部署回执后回填）、`A9_PRESALE_HOT_WALLET_ADDRESS`、`A9_TEAM_WALLET_ADDRESS`、`A9_REQUIRE_RUNNER_HEARTBEAT=1`、`A9_REQUIRE_LATEST_MIGRATION=1`、`A9_REQUIRE_SHARED_RATE_LIMIT=1`、`A9_SHARED_RATE_LIMIT_D1=1` 及模板时长/费率/阈值/硬停线等 | 以 `backend/wrangler.toml` + `operations/lib/production-env.mjs` 生成/预检为准；密钥不写入此表/模板/仓库；`A9_PRESALE_SALE_WALLET_ADDRESS` 未入模板属兼容项（可留空回落 teamWallet，见 docs/84/88）；`A9_ADMIN_ALERT_TG_ID` 等三个名称在旧 `.env.example` 缺失属已知项（见 docs/88） |

### 6.3 密钥名称清单与注入边界（按 docs/88）

- **必需 5 名称**（pilot/public 预检必需，closed 阶段不要求全部存在；**名称存在≠值正确/已送达**）：`A9_BOT_TOKEN`、`A9_TG_WEBHOOK_SECRET`、`A9_ADMIN_OPERATORS`、`A9_ADMIN_TOKEN`、`A9_ADMIN_ALERT_TG_ID`。
- **可选已知名称**：`TONCENTER_API_KEY`（建议，避免匿名限流）、`A9_OFFICIAL_CHANNEL_ID`（需官方频道播报时）、`A9_ADMIN_READ_TOKEN`（只读管理后门，是否采用/入清单待业主定）。
- **Runner 侧单独**（绝不注入 Worker）：`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_D1_DATABASE_ID`、`CLOUDFLARE_API_TOKEN`、`A9_PRESALE_HOT_WALLET_NAME`、`A9_RUNNER_ID`。
- **注入方式/阶段**：由持有人/授权窗口用 `wrangler secret put <NAME>` 从 stdin/提示输入或控制台注入；不把值写入 Wrangler `[vars]`、仓库、文档、聊天、日志或本证据；`secret list` 只确认名称。closed 阶段 `A9_PUBLIC_READ_ONLY=1` 使非 GET 405、Cron 跳过，**Webhook/管理员/告警只宜在获授权的 pilot 阶段验证**；`A9_ADMIN_ALERT_TG_ID` 缺失为静默跳过（docs/88 建议修复，本轮不改代码）；Telegram Webhook 由 Bot API 单独注册（`operations/telegram-webhook-plan.mjs` 只读计划工具，默认不联网；本轮**未调用 Telegram、未 setWebhook**）。Webhook secret 缺失 `503 WEBHOOK_NOT_CONFIGURED`；请求头不匹配 401。
- **Webhook/告警验证**：获授权后在 pilot 小范围验证 `/start` 回复、管理员会话、哨兵测试告警送达与 `admin_alert_state`、Webhook 错误/缺失 secret 负向验证；生产密钥轮换/撤销也需单独授权。

### 6.4 安全/合规门禁（准备核对项，均未在真实环境验证）

- **HTTPS/证书**：域名切换时由 Cloudflare 自定义域/证书接管；切换前核对当前证书与绑定，切后验证 HTTPS/证书链/无混合内容；不删除原证书/域名绑定直到回退期结束。
- **CORS/ton_proof**：核对 `A9_ALLOWED_ORIGINS` 精确三域、`A9_TON_PROOF_DOMAINS` 覆盖 `app.a9.lat,a9.lat,www.a9.lat`（不额外放宽）；`api.a9.lat` 作为 API 域与前端 origin 的 CORS/凭据行为按预检验收；真机 TonConnect/ton_proof 未测（docs/86）。
- **限流/心跳/硬停线**：D1 共享限流开启（`A9_SHARED_RATE_LIMIT_D1=1`）、Runner 心跳要求、最新迁移要求、`A9_HARD_STOP_A9_RAW=1,000,000 A9`（待业主确认是否调整，docs/87）、`A9_PRESALE_MIN_A9_RAW=2,500 A9`、低水位告警阈值口径差异（docs/87 已列，需统一）等按预检/受审配置核对；**不要在关闭态验证中临时开交易**。
- **健康检查**：`/api/health` 在新 Worker 关闭态应反映实际配置/只读/依赖状态；不能把旧 `api.a9.lat` 的 503 当新站结果；切域后复测新端点并保留旧目标回滚。`/api/config` 应体现只读/`liveFundsEnabled=false`/销售钱包等实际值；页面不得含旧数据/测试数据/交易 SDK（只读包要求）。

### 6.5 域名切换顺序、旧目标保留与回滚（按任务书指定顺序）

**切域前必须**：① 真实主网回执+真实地址+私有配置/预检通过；② 新 Worker/Pages 关闭态部署并预览验收；③ 控制台记录**当前**所有 route/自定义域目标（特别是 CD-01：`a9.lat`/`www.a9.lat` 可能指向 `fuse-protocol`，`a9-official-web` 的 route 也可能并存；`api.a9.lat`→`a9mini-v15-worker-production`；`app.a9.lat`→旧 `a9-mini-app` 部署 `354d924d-99f5-440c-b024-31e3fa1b2ef2`）；④ 归档旧 Worker 版本/Pages 部署/证书/配置；⑤ 逐个域的审批、时间窗、回退责任人与健康检查脚本。

| 顺序 | 域 | 切至（新目标） | 切换前旧目标（以控制台现场记录为准） | 切换后立即验收 | 单域回滚 |
|---:|---|---|---|---|---|
| 1 | `api.a9.lat` | 新 Worker `a9-v175-prod-api` 自定义域/route | 旧基线：`a9mini-v15-worker-production`（当前 503） | HTTPS、`/api/health`（新 Worker 状态）、`/api/config`、CORS、ton_proof 域、限流；旧 API 仍在但不接流量 | 恢复切换前记录的旧绑定（旧 Worker 保留） |
| 2 | `a9.lat` | 新只读 web（`a9-v175-prod-web`）的 route/自定义域 | 现场记录；旧基线 custom domain 为 `fuse-protocol`、route 为 `a9-official-web`（CD-01）；保留两者 | 首页 200/内容/HTTPS；旧页面/链接/SEO；不改 `www`/`app` | 仅恢复 `a9.lat` 现场记录的旧 route/custom domain |
| 3 | `www.a9.lat` | 新 web 或保持 301→`https://a9.lat/`（按新站配置） | 现场记录；旧基线 custom domain 为 `fuse-protocol`、route `a9-official-web`；当前 301→a9.lat | 301/200 正确、不中断；与 a9.lat 一致 | 仅恢复 `www.a9.lat` 旧目标 |
| 4 | `app.a9.lat` | 新 web（或 mini，按方案）自定义域/Pages 绑定；**新站必须托管 `a9.json` 与图标** | 旧 `a9-mini-app` 部署 `354d924d-99f5-440c-b024-31e3fa1b2ef2`；同时是 a9.json/图标唯一托管 | 先旁路验收：`https://app.a9.lat/a9.json` 200 且 JSON/SHA/`image` 正确（旧值 465B、SHA `3202356a…`、image=`https://app.a9.lat/assets/token/a9-token-2048.png`）；图标 200 且 SHA=`0718ce6f…1d`、208,594B；再切域并复测；旧部署保留 | 恢复 `app.a9.lat` 到旧 `a9-mini-app` 旧部署（旧 Pages 项目保留），确保 metadata/图标不中断 |

- **切域纪律**：一次只切一个域，记录时间/操作人/切换前 ID/切换后 ID/健康输出/是否回滚；失败立即停后续并仅回退该域；**旧目标（`a9-official-web`、`a9mini-v15-worker-production`、`a9-mini-app` 旧部署及 `fuse-protocol` 绑定）保留到稳定观察期结束**；`test.a9.lat` 在切域稳定后按 C1b 退役；`bronze-testnet.a9.lat` 不擅自处理。`a9.json` 的 `image` 不可改到未验证地址；`metadataUri` 仍按现有 `https://app.a9.lat/a9.json`。
- **切域后**：重新跑只读盘点（应见新 Worker/Pages 绑定与新路由/DNS 记录，旧基线 routes/domains 仍需控制台更新）；验证 `app.a9.lat/a9.json` 与图标由新站提供且旧 `a9-mini-app` 可回退；再获 C1 删除授权前保留旧资源。

### 6.6 生产备份与回滚原则

- 备份清单 B1–B4 是删除旧资源的前置，不替代新 D1 的运维备份；新 D1 首次上线后应建立按日的受控备份（另行授权/定时化，docs/88 D-15 未安装任何定时任务；`operations/backup.mjs` 本地 VACUUM 不等于 D1 导出）。
- 新 Worker/Pages 回滚：保留上一份已验收版本/部署 ID；发布失败回退上一版本或保持关闭态；不删除旧目标；不临时启用交易/资金来“验证”。
- 配置/密钥有误：停发布、保持 `A9_PUBLIC_READ_ONLY=1`/全开关 0；按关闭态修正预检；密钥轮换另授权。任何迁移失败：停，不回滚/改写旧 D1、不改连旧库，保留证据由业主决定。
- 切域回滚：按上表逐域恢复现场记录的旧目标；不删除备份与旧资源。

## 7. 本轮未做、下一批需业主授权的动作清单

### 7.1 本轮明确未做（再次）

- **未** `wrangler d1 export`、未导出/读取任何 D1 数据行、未生成任何备份文件或真实回执；**未**删除/停用/解绑任何 Worker、Pages、D1、Queue、KV、R2、DO、route、自定义域、DNS、Cron；**未**改绑域名；**未** deploy/publish 任何 Worker/Pages；**未** `secret put`/读取 secret 值/修改 `.env`；**未**注册/修改 Telegram Webhook、未调用 Bot API；**未**改任何业务/资金开关、未签名/广播/转账/加池/开轮；**未**提交 Git（由 lead 统一处理）；**未**修改 `docs/76`、`docs/78`、`backend/`、`packages/`、`operations/` 其他文件或上轮 `output/` 快照。
- 只读盘点工具新增的 `--baseline`、对比、书签、全量 backup-required 计数、legacy 表行数仍全部走既有只读白名单（`isReadOnlyWranglerArgs` 单点校验：仅既有只读子命令 + `SELECT` only；拒绝 export/deploy/delete/secret put/写 SQL/多语句/注释后第二语句）。清理工具仍无执行器。

### 7.2 需要业主逐项授权的动作（建议顺序；每项独立）

| # | 动作 | 精确对象/范围 | 现状 | 授权需求/备注 |
|---:|---|---|---|---|
| 1 | **备份窗口 B1+B2（优先）** | B1 11 库 + B2 3 库（见 §4 表） | 未备份/无回执/未导出 | 批准受控目录、操作人、是否加密、保留期；先停旧入口/Cron 写入；完成后交脱敏回执摘要（不交原始数据） |
| 2 | **备份窗口 B3+B4** | B3 9 库 + B4 16 库 | 未备份；B4 未计数 | 同上；B4 同时补实际表计数/对账并确认无在途；任何失败库保留 |
| 3 | **C0 删除（先测试资源）** | 23 项 clean-first（16 D1 + `worker:a9-testmeta-c3f6381` + 6 Pages） | 未删；无回执/授权 | 需 B4 备份回执 + 精确 ID 授权；逐项删前/后复查；可单独先批 |
| 4 | **C1 删除（切换稳定后）** | C1a–C1e（32 Worker + 3 Pages + 4 旧路由/1 端点人工项） | 未删；旧站仍在线 | 需真实主网部署、新站关闭态/切域稳定、CD-01 控制台核对、旧目标归档；每子批单独授权；C1b 的 Queue/KV 暂缓 |
| 5 | **C2 删除（backup-required D1）** | 23 个旧 D1（当前 11 个带 flags） | 未删；全部未备份 | 需对应备份回执 + flags 清零/人工确认 + 旧绑定 Worker 停用/删除 + 重新盘点 + 逐库授权；当前不建议批准任何 C2 项 |
| 6 | **在途/业务责任处置** | bronze `PENDING_PAYMENT=1`；v13 11 笔 refund_nano>0/退款回执 0/sending 1；v17 candidate ANOMALY=93/宝箱 5/质押 1/文件增长；c-lab-ledger ANOMALY=1/质押 3/rate_limit 490；recovery-late PENDING_PAYMENT+ANOMALY；restore 宝箱 4/付费意图 1；5 个 legacy schema 库（alerts 4503 回执、sessions 23/31、phone-lab、verify 两库） | 仅只读聚合；未改任何业务数据 | 业主/业务确认测试痕迹是否需处理、退款/权益是否已结、由谁在何窗口处置并留档；本轮不自动改状态 |
| 7 | **控制台只读补核** | 账号全部 Worker（若另有）、全部 routes、Workers 自定义域（含 CD-01）、DNS 记录、Cron/Triggers、账号级 DO、账号级 Webhook/通知、Queue 积压/DLQ 内容、KV 键值、R2 对象、Telegram Webhook | Wrangler 不可枚举/未读取 | 由业主在控制台导出/截图脱敏只读清单，作为后续删除授权附件；在补核前这些类别不自动清理 |
| 8 | **KV/Queue/DLQ/DO/R2 内容处置** | KV `057797…`、Queue `502497…`、DLQ `020ea4…`、DO `05039a…`、R2 `quest-assets`/`quest-assets-dev` | 未读取；当前不可删/unknown | 另行设计并授权内容读取/备份/清空；R2 归属由业主确认；DO 仅控制台/API |
| 9 | **Pages 拆分决策 + 新 Worker/Pages 部署** | `a9-v175-prod-api`、`a9-v175-prod-web`、方案 A 的 `a9-v175-prod-mini`；只读包先、交易包另批 | 不存在/未部署 | 主网真实回执+真实地址+私有配置/预检后，授权创建/部署关闭态并验收预览；不得先绑正式域 |
| 10 | **密钥注入 + Webhook/告警** | 5 必需 + 可选 2–3 名称；Telegram setWebhook/告警验证；管理员入口决定 | 未注入/未注册；未读值 | 由持有人/授权窗口执行；closed 下只读验证局限说明；pilot 再验 Webhook/管理员/告警；`A9_ADMIN_ALERT_TG_ID` 静默跳过待代码修复/接受 |
| 11 | **逐域切换** | `api.a9.lat` → `a9.lat` → `www.a9.lat` → `app.a9.lat`（按 §6.5；含控制台现场旧目标记录与回滚预案） | 未切域；旧站在线 | 逐域单独授权；先记录旧目标；失败仅回退该域；旧目标保留至稳定；`test.a9.lat` 退役在稳定后 |
| 12 | **主网部署/资金/业务开放（本任务外）** | 五步合约、充值、真实 Runner、pilot/public 开关、真实支付/退款/开轮等 | 未做（见 docs/90） | 按任务书/其他分项单独授权；本清单不构成任何链上/资金授权 |

### 7.3 独立复验命令（只读/本地；不执行备份/删除/部署）

```sh
cd /Users/yu1/Desktop/A9
# 工具与真实快照测试（10/10 通过；测试不调用真实 Wrangler/Cloudflare；真实快照测试读取 output 新快照）
node --test --concurrency=1 operations/tests/cloudflare-cleanup.test.mjs
# 只读预览清理计划（不执行）
node operations/cloudflare-cleanup.mjs --inventory output/cloudflare-inventory-20261219.json --json > /tmp/cf-plan.json
# 只读 Wrangler 白名单/保护不变量自检（测试内）；校验证据哈希
shasum -a 256 -c release-evidence/cloudflare-20261219/SHA256SUMS   # 在仓库根执行（SHA256SUMS 里为相对路径）
# 如需重新实时盘点（会再次只读访问 Cloudflare；不导出 D1、不写）：
node operations/cloudflare-inventory.mjs --out output/cloudflare-inventory-20261219.json \
  --baseline output/cloudflare-inventory-20261218-v2.json
# 证据文件哈希核对
shasum -a 256 release-evidence/cloudflare-20261219/*
```

> 说明：`output/` 为 gitignored 本机证据；干净检出无 `output/cloudflare-inventory-20261219.json` 时真实快照相关测试按既有逻辑跳过（`skip: !existsSync`），其余 9 项测试仍执行。`release-evidence/cloudflare-20261219/` 中的脱敏 JSON/摘要/清单可与本页交叉复验；**原始完整快照与任何备份/导出文件不进入 Git**。

## 8. 需要业主拍板的问题（短清单）

1. 是否批准 **B1+B2 先备份**、随后 B3+B4 备份窗口及受控目录/操作人/加密/保留期？（§4、§7.2 #1–2）
2. 是否批准 **C0 23 项**在 B4 备份回执齐全后先清理？是否同意 **C1/C2 必须等真实主网回滚能力+切域稳定+在途清零**再逐批审批；当前不删任何旧线上/在途库？（§5）
3. **`fuse-protocol` 绑定**（CD-01）由谁在控制台核对并给出当前 a9.lat/www.a9.lat 真实绑定与回滚目标？在核对前是否确认全部保留、不改绑？
4. 在途责任如何处置：bronze `PENDING_PAYMENT=1`、v13 未结退款/`refund_nano>0` 11 笔、v17 candidate ANOMALY=93/5 宝箱/1 质押/持续增长、recovery-late PENDING_PAYMENT+ANOMALY、restore 4 未结束宝箱+open paid intent、c-lab-ledger ANOMALY/质押 3、5 个 legacy schema 库（alerts/sessions/phone-lab/verify×2）——哪些属测试残留可确认清零，哪些需退款/人工处置？谁执行并留档？（§2）
5. 是否确认 **Pages 拆分方案 A（`a9-v175-prod-web` + 新 `a9-v175-prod-mini`）** 还是 B（先只读 web、mini 暂缓）？（§6.1；docs/86 §2.4）
6. 是否确认 `bronze-testnet.a9.lat` 及其 gateway/web/两 D1/路由/域名不随 `test.a9.lat` 退役（先保留）？（§3.3）
7. KV/Queue/DLQ/DO 与 R2 归属/内容处置、控制台只读补核由谁在何窗口完成？（§4.5、§7.2 #7–8）
8. 五密钥注入/管理员入口/告警与 Telegram Webhook 真实注册的授权窗口；`A9_ADMIN_READ_TOKEN` 是否需要；`A9_ADMIN_ALERT_TG_ID` 静默跳过是否先修？（§6.3；docs/88）

---

*配套文件：`operations/cloudflare-inventory.mjs`、`operations/cloudflare-cleanup.mjs`、`operations/tests/cloudflare-cleanup.test.mjs`、`release-evidence/cloudflare-20261219/*`；完整原始快照 `output/cloudflare-inventory-20261219.json`（gitignored，0600）。上轮执行单 `docs/78` 的删除前检查/回滚流程仍适用；本页在 CD-01、全量 backup-required 计数、在途 flags 与工具门禁上补充/纠正上轮结论。*
