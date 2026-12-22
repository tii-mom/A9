# GitHub 与 Cloudflare 上线准备（待授权清单）

> **历史存档**
> 本文是历史快照，当前主网已上线且创世存证已完成。最新状态以 `main` 分支和正式线上环境为准。下文保留当时的技术细节和数据，不作为当前操作指令。

> GitHub 推送已由业主明确授权并完成；旧 Cloudflare 资源已完成只读盘点，未导出、清理或覆盖。
> **2026-12-18 晚最新**：精简清理执行单（按真实资源 ID、保留/备份/可先清/切换后清/未知/禁删分类与分阶段命令）见 `docs/78-Cloudflare清理执行单-20261218.md`，只读盘点工具与默认预览清理工具见 `operations/cloudflare-*.mjs`；本轮仍未导出 D1、未删资源。提交 `8f78c6c` 起仅新建并初始化了独立生产 D1 `a9-v175-prod-ledger`，Worker/Pages 尚未部署、域名未切换。公网只读盘点摘要见 `docs/75-Cloudflare只读盘点-20261218.md`，真实测试网演练见 `docs/77`。

## 1. GitHub（`https://github.com/tii-mom/A9`）

- 目标仓库已非空；`main` 与 `codex/a9-v175-release-readiness` 已推送到 `tii-mom/A9`。本地 `main` 分支可能仍是旧快照，推送与核对必须以 `git rev-parse HEAD`、`git rev-parse origin/main` 为准，不能误切旧本地 main 后推送。
- 每次发布前仍需检查：`node operations/secret-scan.mjs --git --history`、工作树干净、提交只含本仓库历史、`output/candidate-manifest.json` 与当前 HEAD 一致；只推核定提交，不强推、不覆盖远端历史。
- 推后复验：在仓库外全新克隆远端 main，安装锁定依赖并运行适用验证；2026-12-18 已对 `2da21dc` 完成远端克隆复验，完整长期验证另见 `docs/50`。
- 仓库内容不含：私钥/助记词/Token/真实配置、审计报告原文（只保留公开结论与哈希说明）、旧 a9-mini-app/a9-official-web 历史、旧部署包/地址、测试网环境与临时产物。

## 2. 旧 A9 Cloudflare 资源盘点与备份

已使用现有 Wrangler OAuth 完成一次只读盘点：39 个名称含 a9 的 D1、10 个 A9/绑定 a9.lat 的 Pages、35 个 A9 Worker、1 个 A9 相关 KV、2 个 A9 Queue；当前 `a9.lat/www.a9.lat` 仍指向旧 Worker，`app.a9.lat` 仍指向旧 Pages，`api.a9.lat` 仍是旧 Worker 且返回 503，`test.a9.lat` 仍在线。该清单只用于盘点，不是删除清单。备份与清理仍需单独授权：

- D1：列出所有名称/ID/大小/最后写入时间，区分 A9 专属与共享/非 A9；逐库导出：`node operations/backup.mjs --remote-plan --database <name>` 给出的命令（`wrangler d1 export --remote`）、记录可用的 Time Travel 书签、导出文件 SHA-256 存入仓库外受控目录。
- Worker：`wrangler deployments list` / `wrangler secret list`（只看名称）等只读命令，列出 A9 相关路由与绑定（D1/KV/Queue/Durable Object/Cron/域名）。
- Pages：列出所有旧 A9 Pages 项目（`a9-mini-app`、测试站、只读站、验证站等），保留部署版本记录。
- 其他：队列、KV、Durable Objects、定时触发器、自定义域与 Worker 路由；`test.a9.lat` 的 DNS/Pages 绑定。
- 备份校验：每个导出在隔离 SQLite 还原并运行 `node operations/reconcile.mjs --db <还原库>`；核对结构与账目，异常先记录不清理。

## 3. 旧资源清理（需单独删除授权）

- 仅删除明确属于旧 A9 且不共享的资源；保留：`a9.lat` 域名区、Cloudflare 账号、非 A9 资源、`@A9_TonBot`（Webhook 更新按下一步单独处理）。
- 清理顺序建议：先停旧 Worker/Pages 路由与 Cron → 备份复核通过 → 删队列/KV/DO/Worker → 删旧 D1 → `test.a9.lat` 下线 →（最后）清理旧 Pages。
- 记录每个被删资源的 ID、时间、操作人与备份引用；删除不可撤销（除非有备份与重建方案）。

## 4. 新生产环境建设（需授权 + 密钥注入由持有人完成）

1. **D1 已完成**：已创建独立 `a9-v175-prod-ledger` 并写入私有 `backend/wrangler.production.toml`；首迁移 `backend/db/release/0001_a9_v175_bootstrap.sql`（58,022 字节，SHA-256 `b66a2d70...a586`）已应用，78 张表与四类种子核对通过，`d1_migrations` 仅登记该文件。未导入或改动任何旧 A9 D1。
2. **Worker/Pages 尚未创建**：只有真实主网 v17.5 合约广播并核对后，才能替换私有草案中的两个 `REPLACE_AFTER_V175_*` 哨兵、重新通过生产预检并部署 `a9-v175-prod-api` / `a9-v175-prod-web`。当前新 Worker 的业务“队列”存于 D1，不依赖 Cloudflare Queue、KV、R2 或 Durable Object；Cron 只需已声明的 `*/1 * * * *` 和告警通道。
3. 密钥注入（在 Cloudflare 控制台/wrangler secret 中手工注入，绝不入库）：Telegram Bot Token、Webhook Secret、管理员会话/操作员 allowlist 相关配置、TonCenter/行情数据源 Key（如有）、D1 绑定等；核对 `A9_REQUIRE_LATEST_MIGRATION=1`、共享限流 `A9_SHARED_RATE_LIMIT_D1=1`。
4. 保持 7 个业务开关为 `"0"`、`liveFundsEnabled=false`、`A9_REQUIRE_RUNNER_HEARTBEAT=1`、`A9_PILOT_MODE=allowlist` 或 `public`（按业主决定，但名单默认空/受控）。
5. 部署后核对：HTTPS 证书、`/api/config` 返回预期只读态、CORS、`ton_proof` 允许域、限流、日志/告警、Cron 运行、备份任务；先做只读验收。

## 5. 主网合约与资金（需逐项授权）

- 依 `docs/20` 第 5–9 步执行；部署前运行 `node operations/preflight.mjs --production --config operations/config/mainnet.json --wrangler backend/wrangler.production.toml --manifest-out output/candidate-manifest.json` 并固化 commit 与哈希。没有私有配置文件时应失败；预检只是本地格式检查，不能证明线上资源归属，部署地址派生、资金池与治理角色仍需按链上实况单独核对。
- 部署时用最终 `contracts/v17.5/build` 的代码与 ABI；禁止复用任何旧地址/字节；`metadataUri` 最终化后重新派生地址。
- 铸币/弃权/注资/加池/划转库存/开轮/开开关均单独授权与记录；链上动作不可靠回退代码撤销。

## 6. 授权与决定状态

已决定：

1. 已完成：完整仓库已推送到 `tii-mom/A9` 的 `main` 与 `codex/a9-v175-release-readiness`，`5ab0018` 已做远端全新克隆复验。
2. Telegram 仅使用钱包 GRAM 支付，不接 Stars；开关仍默认关闭，开放时由 `A9_TELEGRAM_GRAM_CHECKOUT_APPROVED=1` 单独批准。
3. 宝箱销售款先入团队钱包；STON.fi 等宝箱销售后由业主根据余额人工决定是否建池、何时加池，不自动建池或拆分销售款。
4. 70/30 只是内部暂定测算，不对外展示、不自动分账；全部角色和密钥由业主一人掌握。

仍需按窗口逐项确认/授权：

1. 实时盘点并备份旧 A9 Cloudflare 资源；清理旧资源另需删除授权。
2. 新生产环境命名、域名与密钥注入由业主在具体窗口执行或明确委托。
3. 主网部署、真实签名、最低 GRAM 转入（按 `docs/20` 约 5–6 GRAM 起）与任何真实资金动作。
4. 接受 `docs/60` 列出的合约残余与长期运营责任。
