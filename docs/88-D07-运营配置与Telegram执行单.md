# 88 — D-07 运营配置、管理员入口与 Telegram 执行单（含 D-15 定时化建议）

- 日期：2026-12-19（工作记录；本轮为第二轮独立验收后的修复轮）。
- 对应：`docs/79` D-07、D-15；任务书 §5、§7；D-01 见 `docs/83`，D-02 见 `docs/86`，D-03 见 `docs/84`，D-04 见 `docs/85`，D-05/D-06 见 `docs/87`（由另一工程师完成代码/模板/预检/测试，真实环境未验；本页不重复其结论）。
- **结论**：D-07 的“代码里已存在什么、缺什么”已逐项核实（§2～§5），并交付了离线只读的 Webhook 计划工具与测试（§5、§6）。**本轮没有联网、没有调用 Telegram、没有 setWebhook/getWebhookInfo、没有注入或读取任何真实密钥、没有改 Cloudflare/D1/路由/域名、没有安装或加载任何定时任务、没有做真实 D1 导出/还原、没有对真实生产库运行日报/监控/对账/备份。** 是否接受“静态 `A9_ADMIN_TOKEN` + JSON API + CLI”作为最小运营后台、是否授权真实密钥注入与 Webhook 注册，仍需业主确认（见 `docs/89` 业主短清单）。
- 行号说明：本页引用均为**仓库根相对路径**；行号取本页写入时工作树（2026-12-19 凌晨）。`backend/src/api.mjs`、`backend/src/cf-worker.mjs` 等正被 D-02/D-05/D-06 并行修改，行号可能小幅漂移，检索时以函数名/关键字符串为准。
- 本轮写入范围：仅 `docs/88-D07-运营配置与Telegram执行单.md`、`docs/89-D08-D15-核对与决策清单.md`、`operations/telegram-webhook-plan.mjs`、`operations/tests/telegram-webhook-plan.test.mjs`。未改 `backend/src`、`operations/lib`、`operations/preflight.mjs`、`packages`、`wrangler`、`operations/config/mainnet.example.json`、`docs/83`～`87`、README 等。

## 1. 一页结论

1. **D-01 已覆盖“密钥名称清单”这一层**：`launch.requiredSecrets` 对 pilot/public 强制覆盖 5 个必需名称 `A9_BOT_TOKEN`、`A9_TG_WEBHOOK_SECRET`、`A9_ADMIN_OPERATORS`、`A9_ADMIN_TOKEN`、`A9_ADMIN_ALERT_TG_ID`；`TONCENTER_API_KEY`、`A9_OFFICIAL_CHANNEL_ID` 是可选已知名称（`operations/lib/config.mjs:32-47,184-209`；`docs/83` §7.1/§7.2）。**但预检是离线名称校验**：manifest 只记录 `requiredSecrets` 名称（`operations/preflight.mjs:288-294`），既不能证明 Cloudflare 云端已注入，也不能证明值正确、Telegram 侧已注册 Webhook。
2. **仍未进入模板/示例/执行单的**：`A9_ADMIN_ALERT_TG_ID`、`A9_ADMIN_OPERATORS`、`A9_TG_WEBHOOK_SECRET` 在 `backend/.env.example` 中没有条目（该文件现只有 `A9_ADMIN_TOKEN`、`A9_OFFICIAL_CHANNEL_ID`、`A9_BOT_TOKEN`、`TONCENTER_API_KEY`、`A9_TEAM_WALLET_ADDRESS`、`A9_PRESALE_SALE_WALLET_ADDRESS` 等）；`docs/76` 旧执行单仍未列入这三个名称（仅 `docs/83` §7.1 新列）。`A9_ADMIN_READ_TOKEN` 更不在 D-01 的已知/必需名称、`docs/83`、`.env.example` 或旧执行单中，仅代码读取（`backend/src/api.mjs:159,167-170`）。建议 lead 在最终执行单中补齐，并把 `A9_ADMIN_READ_TOKEN` 明确为“可选只读后门或不需要”。
3. **closed 阶段不会运行告警/Webhook/管理员写**：`A9_PUBLIC_READ_ONLY=1` 时，Worker 在边缘层对一切非 GET/HEAD 请求返回 `405 PUBLIC_READ_ONLY`（`backend/src/cf-worker.mjs:931-937`），`scheduled` 整体 `skipped: PUBLIC_READ_ONLY`（`:1836-1837`）。因此 **Webhook 与管理员会话/写操作只能在获授权的 pilot/public（read-only=0）阶段验收**；closed 下 `/start` 无回复、管理员 POST 405 是阶段行为，不是密钥问题。
4. **告警哨兵缺失变量时的行为是“静默跳过”**：`A9_ADMIN_ALERT_TG_ID` 为空时 `runAdminAlertSentinel` 直接返回 `{ skipped: true, reason: 'ADMIN_ALERT_DISABLED' }`（`backend/src/cf-worker.mjs:2346-2358`），不抛错、不落告警；`A9_BOT_TOKEN` 缺失时哨兵会尝试发送但返回 `BOT_NOT_CONFIGURED`（`backend/src/tg-broadcaster.mjs:1003-1008`），结果按发送失败回滚/重试并让 Cron 记录 `ALERT_DELIVERY_FAILED`（`cf-worker.mjs:1858-1866,2310-2332`），**但同样没有告警送达业主**。最小修复建议见 §4.1、§7。
5. **管理员入口**：仓库内没有调用 `POST /api/admin/sessions` 或 `/api/admin/*` 的前端；实际可用的是静态 `A9_ADMIN_TOKEN` 紧急后门（`X-A9-Admin-Token` 或 `Authorization: Bearer`）加手写 HTTP/CLI。`A9_ADMIN_OPERATORS` 可让指定 Telegram 账号签发 15 分钟管理员会话（`admin-session.mjs:7,69-85`；`api.mjs:753-788`），但需调用方自行拿 `initData` POST；属于“API + CLI 后台”。**是否接受它作为首发最小后台需业主拍板**（§3）。
6. **Telegram Webhook**：`A9_TG_WEBHOOK_SECRET` 未注入时 `POST /api/telegram/webhook` 返回 `503 WEBHOOK_NOT_CONFIGURED`；已注入但请求头 `X-Telegram-Bot-Api-Secret-Token` 不匹配返回 `401 UNAUTHORIZED`（`api.mjs:968-977`）。新增 `operations/telegram-webhook-plan.mjs` 只打印计划与命令（默认不联网、不回显任何密钥值），6 项测试全部通过（§5、§6）。
7. **D-15**：`daily-report.mjs`、`monitor.mjs`、`backup.mjs`、`reconcile.mjs` 都已存在且为人工 CLI（仅 `monitor --send`、`daily-report --send` 才外发）；**没有任何定时任务被安装或加载**。`backup.mjs` 的本地备份只是对“给定的本地 SQLite”做 `VACUUM INTO`，不会从 D1 拉取；`--remote-plan` 只打印 `wrangler d1 export` 等命令、不执行（`operations/backup.mjs:31-66,80-101`）。真实 D1 导出、隔离还原、逐库对账**本轮均未做**；定时化示例见 §4.3，真实 D1 导出仍是单独授权的人工步骤。

## 2. 运营相关变量盘点（以代码为准）

### 2.1 Worker 侧：密钥/受控配置（不要写进 Wrangler `[vars]`）

注入原则：以下名称的值由业主在授权窗口用 `wrangler secret put <NAME>`（从 stdin/提示输入，不把值放在命令参数或仓库）或 Cloudflare 控制台受控注入；**绝不写入 `backend/wrangler.toml`/私有 Wrangler 的 `[vars]`、`operations/config/*.json`、文档、聊天或日志**。`wrangler secret list`（只显示名称）只能证明名称存在，不能证明值正确。

| 名称 | 用途与代码位置 | 谁需要 | 缺失时行为 | 验证/证据 |
|---|---|---|---|---|
| `A9_BOT_TOKEN` | Telegram Bot Token：`initData` 验签（`api.mjs:765,935`，`auth.mjs:108-127`）；Bot 回复（`api.mjs:1217-1227`）；广播/告警发送器（`cf-worker.mjs:489-496`，`tg-broadcaster.mjs:209-211,807-809,1003-1015`）；Runner 广播（`payout-daemon.mjs:270`）；`daily-report` 的 Telegram 通道可用 `A9_REPORT_BOT_TOKEN` 或回退它（`daily-report.mjs:99-102`） | Worker（必需）；Mac Runner（如需广播）；日报定时任务（如走 Telegram） | 验签抛 `AUTH_UNCONFIGURED`（`auth.mjs:109`）：`/api/admin/sessions` 捕获后记失败并返回 401（`api.mjs:764-769`）；`/api/me/telegram` 失败；Webhook 收到命令但回复返回 `BOT_NOT_CONFIGURED` → `503 TELEGRAM_DELIVERY_FAILED`（`api.mjs:1227`）；哨兵发送失败无送达、Cron 记录失败；广播静默 `DISABLED`（`tg-broadcaster.mjs:272,847` 等） | `wrangler secret list` 名称；pilot/public 下真实 `/start` 回复、哨兵测试告警、管理员会话签发；本轮均未执行 |
| `A9_TG_WEBHOOK_SECRET` | Telegram Webhook 请求头 `X-Telegram-Bot-Api-Secret-Token` 的共享密钥（`api.mjs:968-977`）；`routeNeedsChainState` 也先校验它（`cf-worker.mjs:116-123`）；同一值要作为 `setWebhook` 的 `secret_token` 传给 Telegram | Worker + 执行 `setWebhook` 的业主/操作者 | **fail-closed**：`POST /api/telegram/webhook` 返回 `503 WEBHOOK_NOT_CONFIGURED`（`api.mjs:969-971`）；Telegram 会重试待处理更新；`/start`、`/status`、推荐绑定等全部失效 | `wrangler secret list` 名称；`getWebhookInfo` URL 正确且无错误；错误/缺失 secret 头的负向验证（401/503）；`operations/telegram-webhook-plan.mjs` 计划 |
| `A9_ADMIN_OPERATORS` | 管理员短时会话操作员白名单 JSON（格式见 §3.1）；`parseAdminOperatorAllowlist` 在 `admin-session.mjs:40-57`，`POST /api/admin/sessions` 使用（`api.mjs:753-788`） | Worker + 需要签发管理员会话的 Telegram 操作员 | **fail-closed**：无法解析/为空/无有效条目 → `503 ADMIN_SESSION_UNAVAILABLE`（`api.mjs:757-760`）；静态写后门仍可用（若 `A9_ADMIN_TOKEN` 已设）；不存在的 operator 返回 403 | `wrangler secret list` 名称；带真实 `initData` 的 POST 返回 `{token,operatorId,scope,iat,exp,jti}` 并出现 `admin.session.issue` 审计；本轮未执行 |
| `A9_ADMIN_TOKEN` | 静态应急管理员写后门（`api.mjs:158,163-166,285-293`）；也用于本地 `server.mjs` 的 `.env`（`backend/.env.example:41`） | Worker（必需）；业主/应急操作者持有 | 后门关闭；若 `A9_ADMIN_OPERATORS`+`A9_BOT_TOKEN` 正常，仍可通过会话写；两者都不可用时管理员写路由 401；**不会静默放行** | `wrangler secret list` 名称；用占位符的 curl 调只读/写路由；日志与审计出现 `emergency-backdoor` 或会话 `operatorId`；本轮未执行 |
| `A9_ADMIN_ALERT_TG_ID` | 一人值守私人运维告警 Telegram chat id（`cf-worker.mjs:2346-2358`）；与 `A9_BOT_TOKEN` 配合发送；独立于 `A9_BROADCAST_ENABLED` | Worker 告警哨兵 | **静默跳过**：为空 → `runAdminAlertSentinel` 返回 `{skipped:true, reason:'ADMIN_ALERT_DISABLED'}`，不抛错、不发送（`cf-worker.mjs:2355-2358`）；若同时处于 closed/只读，Cron 更早整体跳过（`:1836-1837`） | `wrangler secret list` 名称；pilot/public 下制造/等待一次受控告警并核对 Telegram 收到 + `admin_alert_state` 记录；**仅名称存在不等于已送达** |
| `A9_ADMIN_READ_TOKEN`（可选、当前未入模板） | 只读管理员静态后门（`api.mjs:159,167-170`）；仅在 `allowReadOnly: true` 的 GET 管理路由被接受（如 `admin-routes.mjs:124-125,133-134,160-161,354-356,429-431`） | Worker（如启用只读看板/脚本） | 只读静态后门关闭；`A9_ADMIN_TOKEN` 或有效管理员会话（含 `admin:read`）仍可读；写后门不因它缺失受影响；**不会静默放行** | 当前不在 D-01 已知名称清单、不在 `.env.example`、不在 `docs/83`；若采用需 lead 纳入清单并明确用途（§7） |
| `A9_OFFICIAL_CHANNEL_ID`（可选） | 官方 Telegram 频道广播目标（`cf-worker.mjs:496`；`payout-daemon.mjs:274`；`tg-broadcaster.mjs:362-363`） | Worker/Runner 广播 | 不报错、**静默不投递官方频道**；绑定战队的群播报与 Bot 回复不受影响（`tg-broadcaster.mjs:351-365`） | 名称核对；在 `A9_BROADCAST_ENABLED=1` 的授权测试中核对频道收到消息；本轮未执行 |
| `TONCENTER_API_KEY`（可选、推荐） | 链上读取/TonCenter 请求配额（`cf-worker.mjs:1035,1955`；`api.mjs:1510`；`payout-daemon.mjs:257`） | Worker、Runner | 不 fail-closed；代码回退为匿名请求，公开运营可能遇 429/限流；缺失不会被哨兵单独告警 | 名称核对；观察链上读取 429/失败率；按 `docs/83` §7.2 作为可选推荐名 |
| `A9_PUBLIC_ORIGIN`（**非密钥**，不要当 secret） | 公开站点 origin，用于链接/OG/WebApp 入口（`api.mjs:124-133,1011-1013,1050` 等）；生产模板固定 `https://app.a9.lat`（`backend/wrangler.toml:77`）；D-01 在 pilot/public 要求精确固定域名（`docs/83` §2.1、§3） | Worker 模板 `[vars]`；生成器/预检 | 缺失/不一致 → 候选/生产校验失败（`CANDIDATE_REQUIRED_VARS` 含它，`cf-worker.mjs:508-515,620-625`；pilot/public 模板逐字节校验）；**fail-closed** | `operations/preflight.mjs --production` 报告；Wrangler 模板比对；无需 secret 注入 |
| `A9_TG_BOT_HANDLE`（非密钥） | Bot 用户名（默认 `A9_TonBot`），用于 `t.me/...` 链接、Bot 回复按钮等（`api.mjs:1008,1011-1013,1090-1115,1208-1213`；`cf-worker.mjs:493`） | Worker 模板 `[vars]` | 缺省回退 `A9_TonBot`；不是安全闸门；公开前应确认与实际 Bot 用户名一致 | `backend/wrangler.toml` 模板；真实 Bot 菜单/链接验收 |

补充：
- `A9_BROADCAST_ENABLED`、`A9_PRESALE_OPEN`、卡类开关、双端支付批准等是**业务闸门变量**，不是密钥，已由 D-01 阶段规则覆盖；不在此表重复。
- Runner 侧 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_D1_DATABASE_ID`、`CLOUDFLARE_API_TOKEN`、`A9_PRESALE_HOT_WALLET_NAME`、`A9_RUNNER_ID` 等只给 Mac Runner，**不得注入 Worker**（`docs/83` §7.3）。钱包私钥/助记词/`ACTON_WALLETS_FILE` 等永不进入 Worker，也不在本表。
- CLI 侧环境变量见 §2.3。

### 2.2 与 D-01 `launch.requiredSecrets`/模板/示例/执行单的覆盖关系

| 名称 | `launch.requiredSecrets`（pilot/public 必须） | Wrangler `[vars]`（正确做法：否） | `backend/.env.example` | `docs/83` §7 | 旧执行单 `docs/76` | 备注入 |
|---|---|---|---|---|---|---|
| `A9_BOT_TOKEN` | 必须（`config.mjs:40-42`） | 否 | 有（`:45`） | §7.1 | 旧文泛称 | 还是 `daily-report --telegram-chat-id` 的回退 token |
| `A9_TG_WEBHOOK_SECRET` | 必须 | 否 | **无** | §7.1 | 未列 | lead 在最终执行单/`.env.example` 补齐 |
| `A9_ADMIN_OPERATORS` | 必须 | 否 | **无** | §7.1 | 未列 | lead 补；JSON 格式见 §3.1 |
| `A9_ADMIN_TOKEN` | 必须 | 否 | 有（`:41`，本地 server 用） | §7.1 | 旧文泛称 | 不能写入 Wrangler vars |
| `A9_ADMIN_ALERT_TG_ID` | 必须 | 否 | **无** | §7.1 | 未列 | 缺失静默跳过，见 §4.1 |
| `A9_ADMIN_READ_TOKEN` | **不在已知名称** | 否 | **无** | **未列** | 未列 | 代码只读后门；建议 lead 明确是否采用/纳入可选或必需 |
| `TONCENTER_API_KEY` | 可选（`config.mjs:44-46`） | 否 | 有（`:11`） | §7.2 | — | 建议注入 |
| `A9_OFFICIAL_CHANNEL_ID` | 可选 | 否 | 有（`:44`） | §7.2 | — | 播报官方频道时注入 |
| `A9_PUBLIC_ORIGIN` | 非密钥，不适用 | **是**（模板固定） | 有（`:35`） | §2.1/§3 | 旧 `docs/76:120` 依赖旧哨兵流程 | D-01 以阶段+域名固定校验 |
| `A9_PRESALE_SALE_WALLET_ADDRESS`（D-03） | 非密钥，不适用 | **模板尚未加入**（`backend/wrangler.toml` 无该变量） | 有（`:17`） | 不涉及 | — | `docs/84` §6 要求 lead 在模板/生成器/预检同步；**本轮核对时仍未加入**，属于 D-03 与 D-01 的集成项（不是 D-07 新缺口） |

说明：`operations/lib/config.mjs:184-209` 只做“名称是否在已知集合内、必需名称是否齐全”的校验；`docs/83` §7.2 还说明 `launch.requiredSecrets` 只接受已知名称，未知条目报错且不回显。`operations/preflight.mjs:288-294` 把 `launchStage` 与 `requiredSecrets` 名称写入 manifest；均不读取 secret 值。不要把“预检通过/requiredSecrets 含名称”当作“云端已注入”的证据。

### 2.3 CLI / 本机运营侧变量

| 名称 | 用途与代码位置 | 缺失时行为 |
|---|---|---|
| `A9_ALERT_WEBHOOK_URL` | `operations/monitor.mjs:249`，仅 `--send` 时作为 Webhook 目标（`--webhook` 优先） | 未给 `--webhook` 且未设此变量：需要发送时 `notify` 返回 `{sent:false,reason:'no-webhook'}`，`ok:false`、退出码 1；不加 `--send` 则永远 dry-run 不外发（`monitor.mjs:159-170,230-238`） |
| `A9_DAILY_REPORT_WEBHOOK_URL` | `operations/daily-report.mjs:98`，仅 `--send` 时作为 Webhook 目标（`--webhook` 优先） | 未给 `--webhook` 且未设此变量、又未给 Telegram 参数：`sendDailyReport` 返回 dry-run/未发送，`ok:false`、退出码 1（`daily-report.mjs:68-76,83-86,109`） |
| `A9_REPORT_BOT_TOKEN`（回退 `A9_BOT_TOKEN`） | `operations/daily-report.mjs:99-102`，仅在 `--send --telegram-chat-id <id>` 时用于 Telegram `sendMessage`；`A9_TELEGRAM_API_BASE` 可覆盖 API 基址 | 没有 token 或 chat id：不会走 Telegram，走到 Webhook 或 dry-run；`--send` 未实际发送则退出码 1 |
| `A9_LOCAL_DB`、`A9_CHAIN_STATE`、`A9_BACKUP_ROOT`、`A9_MONITOR_STATE`、`A9_LOG_DIR` 等 | **不是代码内建变量**；仅是 §4.3 定时示例中由运维环境文件自定义的路径变量 | 需运维自行定义；未定义时相应命令缺少 `--db`/路径会报 usage 或把文件当缺失处理 |

**这些 CLI 变量不属于 Worker 密钥，不要注入 Worker。** 另外：`operations/daily-report.mjs`、`monitor.mjs`、`reconcile.mjs` 读取的是本地 SQLite 与本地链快照文件，不是直连 D1/链；见 §4.2。

## 3. 管理员认证、`A9_ADMIN_OPERATORS` 与最小后台评估

### 3.1 `A9_ADMIN_OPERATORS` JSON 格式（`admin-session.mjs:33-57`）

```json
{"123456789":{"operatorId":"ops-alice","scope":"admin:write"}}
```

- key 为 `verifyTelegramInitData` 返回的 Telegram 数字 userId，必须匹配 `/^\d{1,20}$/`；`operatorId` 必须匹配 `/^[A-Za-z0-9._-]{2,64}$/`；`scope` 只能是 `admin:read` 或 `admin:write`。
- 任一字段不合法/缺失/拼错的条目被**跳过**（不会降级为写权限）；解析失败、不是对象、没有任何有效条目 → 返回 `null`。没有通配符/默认 scope；同一 Telegram 账号只能对应一个 operatorId/scope。
- 值本身是 JSON 字符串，作为 Worker secret 注入，不要把真实 Telegram ID/operatorId 写进仓库示例；示例仅是占位。

### 3.2 `POST /api/admin/sessions` 流程（`api.mjs:753-788`，`admin-session.mjs:69-97`）

前置：处于 pilot/public（read-only=0）；`A9_ADMIN_OPERATORS` 可解析且非空、`A9_BOT_TOKEN` 已注入、D1 可用；请求者 Telegram userId 在白名单。
1. 调用方把 Telegram Mini App 提供的 `initData` 放入 `POST /api/admin/sessions` 请求体 `initData`（或由 `extractInitData` 接受的头：`Authorization: tma <initData>` / `X-Telegram-Init-Data`，见 `auth.mjs:152-161`）。
2. Worker 用 `A9_BOT_TOKEN` 做 Telegram `initData` 验签与时效校验（`auth.mjs:108-148`）；失败记一次失败并返回 401；失败达到 5 次/锁定 300 秒（按 IP+签发桶，`admin-session.mjs:8-9,59-66,107-131`）；另有边缘限流 `POST /api/admin/` 60 次/60 秒（`cf-worker.mjs:727-729`）。
3. 用 `identity.telegramUserId` 查白名单；不在名单返回 403 并记失败；**请求体中的 `operatorId`/`scope` 被忽略**，只使用白名单里的值（`api.mjs:775-782`）。
4. 签发 900 秒管理员会话（`admin-session.mjs:7,69-85`）：32 字节随机 token 仅返回一次，D1 只存 SHA-256 哈希、operatorId、scope、iat、exp、jti；返回 `{token, operatorId, scope, iat, exp, jti}`；审计 `admin.session.issue`（`api.mjs:779-786`）。
5. 后续调用在请求头带 `X-A9-Admin-Session: <token>`（`admin-session.mjs:23-31`）；`verifyAdminSession` 校验哈希、未吊销、未过期；`admin:read` 会话可读（`allowReadOnly` 路由），写路由要求 `admin:write`（`admin-session.mjs:87-97`；`admin-routes.mjs` 各写路由 `authorizeAdmin(headers, env)` 默认写）。
6. 会话到期即失效；无自动续期，需重新用 `initData` 签发。`POST /api/admin/sessions/revoke-self` 可吊销当前会话（`api.mjs:789-803`）。另：`POST /api/admin/sessions/revoke` 是管理员吊销**某钱包的会话**（`admin-routes.mjs:181-193`），不是吊销管理员会话，别混淆。
7. 钱包 Bearer 会话（`purpose='bearer'`）**不能**访问 `/api/admin/*`：命中即 `403 ADMIN_BEARER_FORBIDDEN`（`api.mjs:741-748`），在管理员会话签发之前就拦截。
8. 所有 `/api/admin/*`（含 GET 与失败 401）都会尝试写审计（`api.mjs` auditedRequest；`admin-routes.mjs` 各处的 `audit` 参数）。

### 3.3 静态 token 的边界（`api.mjs:153-182,285-293`）

- 传值方式：`X-A9-Admin-Token: <token>` 或 `Authorization: Bearer <token>`。
- `A9_ADMIN_TOKEN`（写）：匹配即 `authorized: true, operatorId: 'emergency-backdoor', scope: 'admin:write', source: 'backdoor'`，可调用所有管理员写路由；不能用于签发带任意 operatorId 的会话（`/api/admin/sessions` 不读取该后门，只认 `initData`）。
- `A9_ADMIN_READ_TOKEN`（可选）：**只在 `allowReadOnly: true` 的调用**（GET 管理只读路由）被接受，scope 标为 `admin:read`、operatorId `emergency-readonly`；写路由不认它。
- 失败锁定同样作用于静态 token 尝试（按 IP 桶）；写后门绕过会话 TTL，因此必须长期保管/轮换，仅作应急。
- 管理路由之外：`GET /api/admin/health` 等只读路由可通过只读 token 或会话；`GET /api/admin/overview` 是 `operator-overview` 的 HTTP 版本（`admin-routes.mjs:133-159`）。

### 3.4 “静态 `A9_ADMIN_TOKEN` + JSON API + CLI”能否作为最小运营后台？

**代码事实**：可以完成日常运营/应急所需的服务端能力（查 overview/health/reviews、处理异常、市场部分付款处置、卡付款单核对、暂停/开关走部署/配置），但没有前端、没有会话签发客户端、没有审计查询 UI、没有审批流/双人复核。所有请求要手写 curl/脚本或 `operations/*.mjs` CLI。
- **作为“最小运营后台”的评估**：在“单人 + 一人值守 + 首发阶段”前提下，**可接受为临时最小方案**，前提是：
  1. 业主确认并书面接受“无管理前端”；高风险写操作（异常退款/市场部分付款处置/卡单核对）仍按 `docs/30`/`docs/60` 的双人复核或证据留档要求手工执行，不能因有 token 就单人跳过核对；
  2. `A9_ADMIN_TOKEN` 为高熵随机值、只存密码管理器/受控 secret 文件，仅应急使用；日常优先用 `A9_ADMIN_OPERATORS` + 短会话（需操作员从 Telegram 获取 `initData`；可用 `curl`/受控小脚本完成，不落盘 token）；
  3. 轮换与吊销流程明确；`A9_ADMIN_READ_TOKEN` 仅在需要只读看板时启用，否则不设；
  4. 所有 `/api/admin/*` 审计可查（有审计 logs；无现成查询 CLI，可直接查 D1/受控工具，需另授权）。
- **不推荐**把静态写后门当作长期唯一入口：它是共享长期凭据、无个人归因（`emergency-backdoor`）、不能签发会话；一旦泄露等同于管理员写权限。

### 3.5 最小管理页方案选项/成本（仅建议，不实现）

| 方案 | 内容 | 成本/前置 | 风险/说明 |
|---|---|---|---|
| A（推荐首发最小） | 无新页面：`A9_ADMIN_TOKEN` 应急 + `A9_ADMIN_OPERATORS` 短会话 + 现有 JSON API + `operations/*.mjs` CLI；附带 `docs/30` checklist 和 curl 示例 | 0 前端开发；需业主确认并授权密钥注入；可能只需补充执行单 | 依赖操作者熟悉 HTTP/CLI；须做好 token 保管与轮换；没有按钮式防误操作 |
| B（最小只读/少量写页） | 私有静态单页（例如 Cloudflare Access 后或 Worker 内受保护路由）：只展示 overview/health/reviews；写操作仍走 CLI 或二次确认；不把 token 嵌入页面，使用管理员会话或手输 token 存内存 | 约 0.5–1.5 人日（不含安全评审/部署/真机验证）；需 CSP、同源、会话/CSRF 设计；建议复用 `/api/admin/*` 而非新增 privilege | 中；页面本身可能成为钓鱼/误操作面；需要单独测试与上线窗口 |
| C（完整管理前端/Telegram 管理 Mini App） | 完整运营台：会话签发、订单/异常/退款/卡单/市场处置、审计查询、审批流 | 数人日到数周；涉及登录、权限、CSRF、移动端真机、审计与回滚 | 高；超出本轮“最小运营”范围，不建议首发前仓促做 |

**需业主确认**：是否接受 A 作为首发最小后台；若要求 B/C，须另开范围与工期并补测试/验收；是否设置 `A9_ADMIN_READ_TOKEN`；谁持有静态 token、如何轮换；是否授权注入 `A9_ADMIN_OPERATORS`/`A9_ADMIN_TOKEN`。

### 3.6 操作示例（占位符；本轮未执行）

```bash
# 1) 只读 overview（静态写后门或只读后门均可；建议仅应急/受限）
curl -sS https://api.a9.lat/api/admin/overview \
  -H "X-A9-Admin-Token: <A9_ADMIN_TOKEN_OR_READ_TOKEN>"
# 2) 用 Telegram initData 签发管理员会话（需 A9_ADMIN_OPERATORS 包含该 tg user）
curl -sS -X POST https://api.a9.lat/api/admin/sessions \
  -H 'content-type: application/json' \
  --data '{"initData":"<telegram_initData_占位>"}'
# 3) 使用会话只读/写（token 仅放内存变量，避免 shell history）
curl -sS https://api.a9.lat/api/admin/overview -H "X-A9-Admin-Session: <session_token>"
# 4) 自行吊销当前管理员会话
curl -sS -X POST https://api.a9.lat/api/admin/sessions/revoke-self -H "X-A9-Admin-Session: <session_token>"
```
不要将 `initData`、token 或真实 Telegram ID 写入仓库/聊天记录；示例仅展示路径与头名称。

## 4. 告警哨兵、日报/监控/备份与 D-15 定时化

### 4.1 告警哨兵：配置依赖与静默跳过

- 入口：`scheduled` 的 `alert_sentinel` 阶段调用 `runAdminAlertSentinel`（`cf-worker.mjs:1853-1870`）。
- **closed/只读阶段整体跳过**：`scheduled` 第一行 `if (env.A9_PUBLIC_READ_ONLY === '1') return { skipped: true, reason: 'PUBLIC_READ_ONLY' }`（`:1836-1837`）。所以 closed 下没有哨兵；**只有在 pilot/public（read-only=0、live funds=1）才真正巡检/可发送**。
- **`A9_ADMIN_ALERT_TG_ID` 缺失 = 静默跳过**：
  ```js
  // backend/src/cf-worker.mjs:2355-2358
  const adminChatId = String(env.A9_ADMIN_ALERT_TG_ID || '').trim();
  if (!adminChatId || !db || !broadcaster || typeof broadcaster.sendAdminAlert !== 'function') {
    return { skipped: true, reason: 'ADMIN_ALERT_DISABLED', results: [] };
  }
  ```
  不抛错、不记录告警；Cron 正常结束，业主收不到任何“告警未配置”的提醒。
- `A9_BOT_TOKEN` 缺失：`sendAdminAlert` 返回 `{sent:false, reason:'BOT_NOT_CONFIGURED'}`（`tg-broadcaster.mjs:1003-1008`）；`evaluateAdminAlertTransition` 回滚 claim 并返回 `send_failed_*`（`cf-worker.mjs:2310-2332`），Cron 阶段抛 `ALERT_DELIVERY_FAILED`（`:1862-1866`）；结果是无送达+日志报错，仍不是业主可见告警。
- 巡检内容（`cf-worker.mjs:2337-2344` 注释与实现）：payout-daemon 心跳超时/降级/队列超时；presale 热钱包可用 GRAM/A9 低水位与探测失败；`NEEDS_REVIEW` 订单/卡任务；ACTIVE 且过观察期末的轮次提醒。冷却 `ADMIN_ALERT_RATE_LIMIT_SEC`；发送失败不消费状态、可重试（`admin-alert-retry.test.mjs` 等既有测试；本轮未重跑）。
- **最小修复建议**（需 lead/业主决定，本轮未改代码）：
  1. **执行侧（零代码，必做）**：pilot/public 开启前由业主核对 `wrangler secret list` 含 `A9_ADMIN_ALERT_TG_ID` 与 `A9_BOT_TOKEN`（仅名称），然后在真实 pilot 窗口验证一次“告警可达”（例如临时触发一个受控的低风险条件或经批准的小工具/测试端点），记录送达时间与 Telegram 消息；没有这一步不得宣称告警就绪。
  2. **代码侧（建议 lead 评估）**：在 pilot/public（或 `A9_LIVE_FUNDS_ENABLED=1`）下，若 `A9_ADMIN_ALERT_TG_ID`/`A9_BOT_TOKEN` 缺失，不要静默 `skipped`，至少让 `/api/admin/health` 暴露一个 `adminAlertConfigured:false` 的只读状态并在部署/巡检启动日志中以非敏感错误码 `ADMIN_ALERT_NOT_CONFIGURED` 显式失败或告警；更严格的做法是把它列为生产启动校验的必需绑定（但注意 `docs/83` 已把名称列入 `requiredSecrets`，运行时校验是否加严需业主确认，避免 emerge/恢复场景被锁死）。不要靠“名称在 requiredSecrets”替代“实际注入/可达”验证。

### 4.2 当前人工 CLI 清单（均非定时自动化）

| 工具 | 作用/关键参数 | 发送条件 | 依赖与限制 |
|---|---|---|---|
| `operations/daily-report.mjs` | 汇总本地账本/链快照/备份，生成中文日报（`--db` 必填；`--config`、`--chain-state`、`--last-backup`、`--now`、`--json`） | 仅 `--send`；Telegram（`--telegram-chat-id` + `A9_REPORT_BOT_TOKEN`/`A9_BOT_TOKEN`）或 Webhook（`--webhook`/`A9_DAILY_REPORT_WEBHOOK_URL`） | 不直连 D1/链；需要本地 SQLite 副本与可选链快照、备份 metadata；`--send` 无可用通道时 `ok:false` 退出 1（`:89-109`） |
| `operations/monitor.mjs` | 巡检：runner 心跳、对账异常/义务、链快照库存/角色余额、退款准备金、备份新鲜度；带 state 去重/冷却（默认 3600s）与恢复通知 | 仅 `--send`；Webhook（`--webhook`/`A9_ALERT_WEBHOOK_URL`）。**不支持直接 Telegram** | `--db` 缺省时跳过 DB/心跳/对账；`--chain-state` 缺省时跳过链/库存/退款检查（若给了路径但读失败 → `chain:stale` critical）；`--last-backup` 缺省不告警备份；`--send` 无 webhook 时发送失败、退出 1（`monitor.mjs:29-128,172-238,241-262`） |
| `operations/backup.mjs` | 本地 SQLite 一致性快照：`--db <sqlite> --out <新目录>`（`VACUUM INTO` + `schema.sql` + `metadata.json`：SHA-256/结构指纹/逐表行数；目标目录必须不存在，绝不覆盖）。`--remote-plan --database <D1名> [--env] [--out 外部目录]` 仅打印远端导出计划；默认目录 `~/A9-release-evidence/d1-backups/<timestamp>`（占位符需替换） | 不发送任何网络 | 只操作本地 SQLite；`--remote-plan` 只打印、不调用 wrangler；输出目录必须在仓库外（`assertOutsideRepository`，`backup.mjs:68-101`） |
| `operations/restore.mjs` | 从备份目录还原到**全新路径**（`--backup <dir> --to <new path>`）；校验 SHA-256、`PRAGMA integrity_check`、结构指纹、逐表行数；目标已存在拒绝 | 不发送网络 | 不覆盖既有文件；不触达 D1；本轮未执行 |
| `operations/reconcile.mjs` | 只读本地 SQLite 的预售账本对账（订单 ↔ 入站 ↔ 出账/退款 ↔ 借记 ↔ 卡任务），异常非零退出（`--db` 必填）；`obligations` 用于 overview/monitor | 不发送网络 | 表范围见 `reconcile.mjs:11-13`：`presale_*`、`hot_wallet_payout_debits`、`presale_order_reservations`、`quest_card_chest_jobs`、`runner_heartbeats`；**不含卡市场/合成/官方购卡 A9 台账**（见 `docs/89` D-10） |

### 4.3 建议的定时化示例（**仅文档文本；本轮未安装、未加载、未运行**）

前提/边界：
- 本机需要先有**新鲜的本地 SQLite 副本**；仓库没有“自动从 D1 导出并替换本地库”的脚本（`--remote-plan` 只打印命令）。没有该步骤，任何定时备份/日报/监控都只是对同一份旧本地库重复操作。真实 D1 导出/导入/隔离还原必须按 §4.4 单独授权；定时任务只做“导出完成后”的本地步骤。
- `--chain-state` 需要运营链快照 JSON（字段形状为 `operator-overview`/`monitor` 所消费的 `generatedAt`、`roleBalancesGram`、`pendingDeposits`、`pendingTicketConfirms`、`protocolState` 等）。**本仓库 `operations/` 没有找到生成该文件的现成 CLI**；`operations/mainnet-wallet-state.mjs` 输出的是另一形状（`wallets[]`，无 `roleBalancesGram`），不能直接当作 `--chain-state`。在拿到真实快照前，`monitor` 省略 `--chain-state` 会跳过链/库存/退款检查；给了不可读路径则报 `chain:stale`。请 lead 在发布执行单中明确快照来源与路径（待核/待安排）。
- 以下示例使用占位符：`<A9_REPO>`（当前工作区为 `/Users/yu1/Desktop/A9`）、`<NODE_BIN>`（`command -v node` 的绝对路径）、`<OPS_ENV_FILE>`（建议 `~/A9-ops/ops.env`，`chmod 600`，仓库外，不放 Git）、`<A9_LOCAL_DB>`、`<A9_CHAIN_STATE>`、`<A9_BACKUP_ROOT>`、`<A9_MONITOR_STATE>`、`<A9_LOG_DIR>`。
- `ops.env` 示例（仅路径与 Webhook，不放 Worker 密钥；若日报走 Telegram 则用专用的 `A9_REPORT_BOT_TOKEN`，不要复用高权限凭据）：
  ```sh
  A9_REPO=/Users/yu1/Desktop/A9
  NODE_BIN=/opt/homebrew/bin/node
  A9_LOCAL_DB=/Users/yu1/A9-ops/data/a9-mainnet.sqlite
  A9_CHAIN_STATE=/Users/yu1/A9-ops/data/chain-state.json
  A9_BACKUP_ROOT=/Users/yu1/A9-ops/backups
  A9_MONITOR_STATE=/Users/yu1/A9-ops/state/monitor-state.json
  A9_LOG_DIR=/Users/yu1/A9-ops/logs
  A9_ALERT_WEBHOOK_URL=https://<告警接收端占位>
  A9_DAILY_REPORT_WEBHOOK_URL=https://<日报接收端占位>
  ```

**launchd 示例（仅文本，不安装）**：`~/Library/LaunchAgents/lat.a9.ops.monitor.plist`（位置仅说明，本轮未创建）

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>lat.a9.ops.monitor</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-lc</string>
    <string>set -a; . "$HOME/A9-ops/ops.env"; set +a; mkdir -p "$A9_LOG_DIR" "$(dirname "$A9_MONITOR_STATE")"; cd "$A9_REPO" &amp;&amp; exec "$NODE_BIN" operations/monitor.mjs --config operations/config/mainnet.json --db "$A9_LOCAL_DB" --chain-state "$A9_CHAIN_STATE" --last-backup "$A9_BACKUP_ROOT/latest" --state "$A9_MONITOR_STATE" --send &gt;&gt; "$A9_LOG_DIR/monitor.log" 2&gt;&amp;1</string>
  </array>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>/Users/yu1/A9-ops/logs/launchd-monitor.err.log</string>
</dict>
</plist>
```
（`latest` 软链/指针需在每次本地备份成功后由运维步骤更新，`backup.mjs` 不会自动创建；若不喜欢软链，改传某个具体备份目录。）

**crontab 示例（仅文本，不安装；cron 中 `%` 必须写成 `\%`）**：

```cron
# 每 5 分钟：监控告警（仅当本地库与链快照已刷新；无链快照时不要误以为已覆盖库存）
*/5 * * * * cd <A9_REPO> && set -a && . <OPS_ENV_FILE> && set +a && "$NODE_BIN" operations/monitor.mjs --config operations/config/mainnet.json --db "$A9_LOCAL_DB" --chain-state "$A9_CHAIN_STATE" --last-backup "$A9_BACKUP_ROOT/latest" --state "$A9_MONITOR_STATE" --send >> "$A9_LOG_DIR/monitor.log" 2>&1
# 每日 00:10：运营日报
10 0 * * * cd <A9_REPO> && set -a && . <OPS_ENV_FILE> && set +a && "$NODE_BIN" operations/daily-report.mjs --config operations/config/mainnet.json --db "$A9_LOCAL_DB" --chain-state "$A9_CHAIN_STATE" --last-backup "$A9_BACKUP_ROOT/latest" --send >> "$A9_LOG_DIR/daily-report.log" 2>&1
# 每日 03:00：对账（异常非零退出，需检查日志）
0 3 * * * cd <A9_REPO> && set -a && . <OPS_ENV_FILE> && set +a && "$NODE_BIN" operations/reconcile.mjs --db "$A9_LOCAL_DB" --json >> "$A9_LOG_DIR/reconcile.log" 2>&1
# 每日 03:30：本地备份（输出目录必须不存在；由日期命名；成功后人工/运维更新 latest 指针）
30 3 * * * cd <A9_REPO> && set -a && . <OPS_ENV_FILE> && set +a && "$NODE_BIN" operations/backup.mjs --db "$A9_LOCAL_DB" --out "$A9_BACKUP_ROOT/$(date +\%Y\%m\%d-\%H\%M)" >> "$A9_LOG_DIR/backup.log" 2>&1
```

建议顺序（人工/未来授权）：授权窗口做真实 D1 导出 → 导入为本地 SQLite → `reconcile`/`daily-report`/`backup`（本地）→ 更新 `latest` 指针。失败/退出码检查要接入告警接收端；`monitor`/`daily-report` 日志本身不会反向发 Telegram（除非配置了发送目标并实际成功）。

### 4.4 为什么“自动备份”不能替代真实 D1 导出/还原

1. `backup.mjs` 的 `backup()` 只读取 `--db` 传入的**本地 SQLite 文件**并 `VACUUM INTO` 到新目录（`backup.mjs:31-66`）；它没有 Cloudflare API/wrangler 调用，不会从 D1 拉数据。
2. 若没有先做真实 `wrangler d1 export --remote`（或等价受权导出）并把 SQL 导入本地库，本地库可能是旧的/空的/不存在；备份再定时、再校验 SHA，也只是备份旧数据，**不能证明生产 D1 当时的账本状态**。
3. `backup.mjs --remote-plan` 只生成命令：`wrangler d1 export <db> --remote --output <外部目录>/d1.sql`、`wrangler d1 time-travel info`、`shasum -a 256`、`sqlite3 d1.sqlite < d1.sql`、`reconcile`（`backup.mjs:89-100`）；这些命令需要 Cloudflare 凭据与单独授权，**工具不会执行**。
4. `restore.mjs` 也只还原到本地全新路径并做完整性/结构/行数核对，不写回 D1；D1 侧恢复（Time Travel/重新导入）需要另行授权与回执。
5. **本轮事实**：未运行 `backup()`、未运行 `restore.mjs`、未执行 `wrangler d1 export`/Time Travel、未对真实 D1 或真实生产库做逐库对账；不改动任何真实备份目录；仓库中没有安装/加载任何 launchd/cron 任务。真实导出/还原/逐库对账仍为外部授权待办（`docs/79` §10；任务书 §6）。

### 4.5 本轮验收清单（D-07/D-15）

- [x] 核对代码中的运营密钥名、用途、缺失行为、与 D-01 覆盖关系（§2）。
- [x] 核对 `A9_ADMIN_OPERATORS` JSON 格式与 `/api/admin/sessions` 流程（§3.1、§3.2）。
- [x] 给出最小后台评估/选项/成本（§3.4、§3.5）——**未实现页面**。
- [x] 给出 Webhook 离线计划工具与测试（§5、§6）——**未联网、未执行 setWebhook**。
- [x] 给出告警/日报/监控/备份现状、定时化示例与 D1 导出边界（§4）。
- [ ] 真实密钥注入、`wrangler secret list` 实查、`setWebhook`/`getWebhookInfo`、真实 Telegram 送达验收、真实告警测试（**全部未做**，需业主单独授权与 pilot/public 环境）。
- [ ] 真实 D1 导出、隔离还原、逐库对账（**未做**）。
- [ ] 安装/加载 launchd 或 cron（**未做**，仅文档示例）。
- [ ] 业主确认最小后台方案与是否采用 `A9_ADMIN_READ_TOKEN`（待定，见 `docs/89`）。

## 5. Telegram Webhook 只读计划工具与执行单

### 5.1 工具

- 文件：`operations/telegram-webhook-plan.mjs`（纯离线；只导入 `node:path`/`node:url`；不调用 fetch/http/https；不读取或输出任何密钥值）。
- 用法：
  ```bash
  node operations/telegram-webhook-plan.mjs            # 默认：中文计划 + 命令 + 期望 + 排查 + 回退
  node operations/telegram-webhook-plan.mjs --json     # 机器可读（schema: a9-telegram-webhook-plan/1）
  node operations/telegram-webhook-plan.mjs --help
  ```
- 本机环境检查只输出 `set`/`missing`（覆盖 `A9_BOT_TOKEN`、`A9_TG_WEBHOOK_SECRET`、`A9_ADMIN_ALERT_TG_ID`、`A9_ADMIN_OPERATORS`、`A9_ADMIN_TOKEN`、`A9_ADMIN_READ_TOKEN`、`A9_OFFICIAL_CHANNEL_ID`、`A9_PUBLIC_ORIGIN`、`A9_TG_BOT_HANDLE`）；**本机 set 不代表 Cloudflare 已注入**，也不读取值。
- 默认计划步骤：① 只读 `getWebhookInfo`；② 只读核对 Worker secret 名称；③ **仅在业主单独授权后手动** `setWebhook`；④ 再次 `getWebhookInfo`；⑤ 真实 Telegram 手动验收；⑥ 授权后回退 `deleteWebhook`（或恢复旧 URL）。所有命令使用 `$A9_BOT_TOKEN`/`$A9_TG_WEBHOOK_SECRET` 变量引用或占位符，不在命令中出现真实值；`network:false`、`mutatesExternalState:false`。

### 5.2 执行步骤（仅在业主授权窗口手动执行；本轮未执行）

1. **先决**：`docs/83` 的 pilot/public 预检通过；Worker 已部署到目标环境且 read-only=0；`api.a9.lat` 路由/证书/健康检查通过；已获“注入密钥 + 注册 Webhook + 验收”的书面授权与时间窗口。
2. 在私有受审 Wrangler 目录核对名称：`npx wrangler secret list --env production`（只读，仅名称；确认 5 个必需名称 + 需要的可选名称；不截图/粘贴到公开处）。
3. 记录当前状态（只读）：
   ```bash
   curl -sS "https://api.telegram.org/bot${A9_BOT_TOKEN}/getWebhookInfo"
   ```
   记录 `result.url`（若已有）、`pending_update_count`、`last_error_date/message`。
4. 授权后设置 Webhook（手动；`$A9_BOT_TOKEN`/`$A9_TG_WEBHOOK_SECRET` 从受控 secret 来源载入本机环境）：
   ```bash
   curl -sS -X POST "https://api.telegram.org/bot${A9_BOT_TOKEN}/setWebhook" \
     --data-urlencode "url=https://api.a9.lat/api/telegram/webhook" \
     --data-urlencode "secret_token=${A9_TG_WEBHOOK_SECRET}"
   ```
   期望：`{"ok":true,"result":true,"description":"Webhook was set"}`。不要加 `drop_pending_updates=true`（除非业主明确接受丢失待处理更新）；不把值写进 shell 历史/脚本/文档。
5. 再次 `getWebhookInfo`：`result.url` 必须精确等于 `https://api.a9.lat/api/telegram/webhook`；`pending_update_count` 不持续增长；无新增 `last_error_message`。注意 `getWebhookInfo` **不会回显 secret_token**。
6. 真实 Telegram 验收（手动、受控账号）：向 Bot 发 `/start`（或 `/help`）→ 收到菜单/帮助回复；Worker 日志/审计可见处理成功。可选的负向验收：错误或缺失 `X-Telegram-Bot-Api-Secret-Token` 的请求返回 401；未配置 secret 返回 503（在隔离/授权窗口做，避免污染生产去重表）。记录执行人、时间、脱敏响应摘要、截图/文字与结论。**`setWebhook` 返回 ok 不等于端到端已验收。**
7. 回退：授权后执行 `deleteWebhook`，或把 URL 改回第 3 步记录的旧值；保留 Worker secret，除非同时评估管理员会话/Bot 功能影响；回退后再次 `getWebhookInfo` 确认。

### 5.3 期望响应

- `getWebhookInfo`：HTTP 200，`ok:true`；`result.url` 正确；`pending_update_count` 接近 0；无 `last_error_date/last_error_message`。Telegram 不回显 `secret_token`，不能据此验证 secret 已同步。
- `setWebhook`：HTTP 200，`{"ok":true,"result":true,"description":"Webhook was set"}`。
- `deleteWebhook`：HTTP 200，`{"ok":true,"result":true,"description":"Webhook was deleted"}`，随后 `getWebhookInfo` 的 `url` 为空。

### 5.4 排查（完整表见工具输出/`TROUBLESHOOTING`）

| 现象 | 首要核对 | 处理 |
|---|---|---|
| `405 PUBLIC_READ_ONLY` | 是否 closed（`A9_PUBLIC_READ_ONLY=1`） | 仅在授权 pilot/public 验证；不是密钥问题（`cf-worker.mjs:931-937`） |
| `503 WEBHOOK_NOT_CONFIGURED` | Worker 是否注入 `A9_TG_WEBHOOK_SECRET` | `wrangler secret put` 从 stdin/提示注入；核对部署版本（`api.mjs:968-971`） |
| `401 UNAUTHORIZED` | `setWebhook` 的 `secret_token` 与 Worker secret 不一致 / 代理丢头 | 用同一受控来源重新 setWebhook；确认 `X-Telegram-Bot-Api-Secret-Token` 到达 Worker（`api.mjs:972-977`） |
| `503 TELEGRAM_DELIVERY_FAILED` | `A9_BOT_TOKEN` 或 Telegram 回复失败 | 核对 Bot Token 名称已注入与 Worker 日志 `sendRes.reason`；Telegram 会重投（`api.mjs:1217-1227`） |
| `503 IN_PROGRESS` / `pending_update_count` 增长 | 同一 update 并发处理、URL/TLS/路由、5xx | 等 Telegram 重试；查 `getWebhookInfo.last_error_message` 与 Worker；不要盲目 `drop_pending_updates` |
| `setWebhook` 400 | URL 非 HTTPS/证书/端口、secret 含非法字符/超长 | 先验收域名/证书；secret 用 1–256 位 `[A-Za-z0-9_-]` |
| `/start` 无回复 | Webhook URL、secret、Bot Token、closed 405、命令是否受支持 | 逐项核对；用真实账号验收，不以 `setWebhook ok` 代替 |

### 5.5 回退

- 首选：`deleteWebhook`（预期 `{"ok":true,"result":true,"description":"Webhook was deleted"}`）；或把 Webhook 恢复到第 3 步记录的旧 URL。
- 不建议在未评估影响前删除 `A9_BOT_TOKEN`/`A9_ADMIN_*` secret；它们还影响 Bot 回复、管理员会话、告警。任何轮换都需记录变更窗口并重新验证。
- 本轮未执行上述任何外部操作。

## 6. 测试记录（本轮）

```bash
node --test operations/tests/telegram-webhook-plan.test.mjs
# 结果：tests 6 / pass 6 / fail 0（2026-12-19 凌晨，本地离线）
```

覆盖断言（文件：`operations/tests/telegram-webhook-plan.test.mjs`）：
1. 默认计划 `network:false`、`mutatesExternalState:false`、步骤只含“不执行”的检查/手动/回退；`getWebhookInfo`/`setWebhook`/`deleteWebhook` 命令使用 `${A9_BOT_TOKEN}`、`${A9_TG_WEBHOOK_SECRET}` 引用与固定 URL。
2. 设置 9 个哨兵环境变量值后，`JSON.stringify(plan)` 与 `--json`/默认文本输出均不含任何哨兵值或显著片段；环境状态只报 `set/missing`。
3. 空环境/无 token 仍能生成完整计划。
4. 调用期间替换 `globalThis.fetch` 计数为 0；源码不含 `fetch(`、`XMLHttpRequest/WebSocket`、`node:http(s)/net/tls/dns` 导入或 `request(` 调用，仅导入 `node:path`、`node:url`。
5. CLI `--json` 可解析；默认文本与 `--help` 正常、无泄漏。
6. 未联网、未调用 Telegram、未执行 `setWebhook`/`getWebhookInfo`/`deleteWebhook`；未读取真实密钥（测试使用 canary 字面量）。

类型分界：以上只是本地离线工具/测试证据；不代表 Cloudflare 密钥已注入、Telegram Webhook 已注册、机器人已回复或告警已送达。

## 7. 待 lead 集成 / 需代码修复 / 待业主事项（D-07 部分）

**建议 lead 在最终执行单/配置中补的（本轮不越界改）：**
1. 在 `backend/.env.example`（本地 dev 用）和 `docs/76`/最终生产执行单的“密钥名称清单”中补 `A9_TG_WEBHOOK_SECRET`、`A9_ADMIN_OPERATORS`、`A9_ADMIN_ALERT_TG_ID` 的名称与注入方式（值永不写入）；说明它们只能 `wrangler secret put`，不能进 `[vars]`。
2. 决定 `A9_ADMIN_READ_TOKEN`：若需要只读后门，则加入 `operations/lib/config.mjs` 的已知可选名称（或必需，由业主定）、`.env.example`、执行单与预检文档；若不需要，在执行单明确“不设置”，同时说明只读看板需用 `A9_ADMIN_TOKEN` 或管理员会话。
3. 核对并（若仍未做）把 `A9_PRESALE_SALE_WALLET_ADDRESS` 纳入 Wrangler 模板/生成器/预检（`docs/84` §6；本轮写入时 `backend/wrangler.toml` 与 `operations/lib/production-env.mjs` 尚未见该变量），确保 D-03 与 D-01 集成闭合。
4. 在 pilot/public 开启前增加“真实注入验证”步骤：`wrangler secret list` 名称核对（仅名称）+ `A9_ADMIN_ALERT_TG_ID`/`A9_BOT_TOKEN` 的受控告警送达验收 + Telegram Webhook 真实回复验收；预检 manifest 不能替代这些外部验证。
5. 评估是否加入代码级“告警未配置”显式检查（§4.1 第 2 点）；本轮未改代码，若 lead/业主认可，请另行授权并在 `api.mjs`/`cf-worker.mjs` 增加测试（不要静默跳过）。
6. D-15：是否把 `docs/88` §4.3 的 launchd/cron 示例变成仓库内受审脚本/安装步骤，取决于业主决策；本轮仅文档示例、未安装、未运行真实 D1 导出/还原。
7. 若业主要求最小管理页（方案 B）或自动 D1 导出定时任务，均超出本轮范围，需另开任务与授权。

**需业主确认**：见 `docs/89` 末尾“业主短清单”（最小后台选择、密钥注入与 Webhook 授权、告警/备份/监控定时化范围、是否启用 `A9_ADMIN_READ_TOKEN`）。
