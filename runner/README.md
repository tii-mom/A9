# A9 Mac Runner（本地发货/退款签名服务）运维说明

> 本目录不包含任何真实密钥，也不会自动启动真实签名服务。`runner/a9-runner.mjs` 默认只输出计划，写入 plist / 调用 `launchctl` 需要显式 `--apply` 且 `A9_RUNNER_APPLY=YES`。

## 1. 组成

- **实际签名与出账进程**：复用 `backend/src/payout-daemon.mjs`（`PresalePayoutRunner`/`PayoutDaemon`，与 Cloudflare Worker 共享 D1 账本语义）：
  - 单调租约（`runner_leases`/`delivery-lease`），续租写入校验 key/owner/epoch 且 `lease_until > now`，到期禁写；
  - 广播前先持久化确定性标识（`presale_payouts.query_id`、状态 `BROADCASTING`），超时只查链不重发；
  - 重复通知按持久化键去重；库存与未确认支出以 D1 账本为准；
  - 私钥只在 Mac 本地环境文件/受控文件中使用，不进入 Worker、仓库或日志。
- **管理工具**：`runner/a9-runner.mjs`（`status/start/stop/restart/install/uninstall/recover`）。
- **自启动**：macOS LaunchAgent `lat.a9.runner`（`~/Library/LaunchAgents/lat.a9.runner.plist`）。

## 2. 首次安装（由持有人执行）

1. 安装 Node ≥22；进入仓库根目录。
2. 创建环境文件（权限 600，**不入库**）：
   ```sh
   mkdir -p ~/.config/a9 ~/Library/Logs/a9-runner && chmod 700 ~/.config/a9 ~/Library/Logs/a9-runner
   $EDITOR ~/.config/a9/a9-runner.env && chmod 600 ~/.config/a9/a9-runner.env
   ```
   需要的变量见 `backend/.env.example` 与 `backend/README.md`（D1/TonCenter/钱包/心跳等；实盘签名还要求 `OPS_EXECUTE=1`、`OPS_CONFIRM=YES`、主网 `OPS_CONFIRM_MAINNET=YES`）。
3. 先看计划：`node runner/a9-runner.mjs install`（只打印 plist 与步骤）。
4. 正式安装（在批准的维护窗口）：`A9_RUNNER_APPLY=YES node runner/a9-runner.mjs install --apply`，再 `node runner/a9-runner.mjs start --apply`（同样需 `A9_RUNNER_APPLY=YES`）。
5. 验证：`node runner/a9-runner.mjs status`；`curl -fsS http://127.0.0.1:<healthPort>/health`；数据库 `runner_heartbeats.last_seen_at` 应每 30–60 秒刷新。

## 3. 日常与故障处理

| 场景 | 处理 |
|---|---|
| Mac 重启 | LaunchAgent `RunAtLoad` 自动拉起；`node runner/a9-runner.mjs status` 与心跳确认；未恢复则 `start --apply` |
| 停单但继续履约 | 只关闭 Worker `A9_PRESALE_OPEN` 等开关，**不要停 runner** |
| 全量暂停 | `node runner/a9-runner.mjs stop --apply`（需 `A9_RUNNER_APPLY=YES`）；已广播交易不可撤销，仅等待链上确认 |
| 心跳过期/进程崩溃 | 看 `~/Library/Logs/a9-runner/runner.err.log`；重启前先按 `node runner/a9-runner.mjs recover --db <本地库>` 核对 BROADCASTING/RETRY/NEEDS_REVIEW，**禁止手工重发签名** |
| 疑似重复广播 | 先按持久化 `query_id` 查链；只在确认未上链且租约状态允许时由 daemon 自身重试 |
| 升级 | 更新代码 → `node runner/a9-runner.mjs restart --apply`；重启不改账本 |

## 4. 隔离演练（无需真实网络/密钥）

- 单元测试：`node --test --test-concurrency=1 runner/tests/*.test.mjs`（plist 生成、命令计划不执行、恢复快照读取）。
- 离线恢复演练：在临时目录创建本地 SQLite → 写入模拟 `runner_heartbeats`/`presale_payouts` 行 → 运行 `recover --db` 与 `operations/reconcile.mjs` 验证只读诊断与非零退出语义。
- 真实签名服务的演练不得在未获业主授权时启动；`payout-daemon` 自身的租约/超时/恢复场景由 `backend/tests/` 的成熟用例覆盖（见 `backend/README.md`）。

## 5. 边界与残余

- LaunchAgent 环境文件权限与磁盘加密由持有人负责；本仓库 `.gitignore` 已排除 `.env*`、`*.key`、`*.secret.json`、`runner.local.json`。
- 停机的瞬间无法写回心跳/状态：接单端可能在心跳过期前仍沿用旧状态（默认阈值 120 秒，范围 30–180）；监控对此告警。
- 票据长期 TON 租金（约 12 年边界、21 年需充值）不由 runner 自动充值，需按 `docs/` 中值班清单人工监控补款。
