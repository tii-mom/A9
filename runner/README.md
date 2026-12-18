# A9 Mac 发货与退款程序

`runner/a9-runner.mjs` 管理 macOS LaunchAgent `lat.a9.runner`。签名程序位于 `backend/src/payout-daemon.mjs`，使用租约、出账前落库的 queryId、上链结果核验和去重。私钥留在 Mac 持有人的 Acton 钱包中。

## 安全预览

```sh
node runner/a9-runner.mjs install
node runner/a9-runner.mjs start
node runner/a9-runner.mjs recover --db <隔离还原的账本>
node --test --test-concurrency=1 runner/tests/*.test.mjs
```

安装和启停默认只打印计划。`status` 默认只查询本机 launchd 进程；加 `--check-config` 才同时执行离线配置检查。`check` 只检查持有人事先准备的配置，不访问节点、不联网、不签名。`recover` 读取数据库时请提供本地副本。自动化测试只在临时目录检查 plist、模拟 Acton 版本、配置权限和恢复行为，不启动 LaunchAgent。

## 启动条件

1. 使用稳定路径安装 Node 24 和 Acton 1.1.0。LaunchAgent 记录安装时的 Node 绝对路径，重启时依次从 `~/.acton/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin`、`/bin` 查找 Acton。移动项目或升级 Node 后先核对路径。
2. 持有人在仓库外创建 `~/.config/a9/a9-runner.env`，上级目录权限 700，文件本人所有、权限 600，禁止软链接。参考 `backend/.env.example` 填写必要的网络、主币与商城钱包地址、D1、节点和心跳变量。环境文件为普通键值格式，不执行 shell 命令，不展开变量。勿复制 Worker 管理员凭据或写入助记词。
3. 预演进程仍可能访问节点并写入心跳。使用隔离账本和隔离节点，不与正常履约共用 runnerId。完全离线的演练使用 `node operations/drill-flow.mjs`。
4. 主网执行仅认 v17.5、独立商城钱包及与 Worker 共享的 D1，拒绝本地 SQLite 和退役推广钱包。V2、V3 节点都需指向同一主网。上线前人工核对 D1 ID、节点归属、Acton 钱包名称与权限、扫描起始时间和订单开关。`check` 无法证明远端归属或余额。
5. `node runner/a9-runner.mjs check` 只输出模式、网络、协议与端口。实盘模式在获得单独批准后才可检查和安装，额外要求 `--live`、`OPS_EXECUTE=1`、`OPS_CONFIRM=YES` 和 `OPS_CONFIRM_MAINNET=YES`。默认预演 plist 不包含 `--execute`，修改 OPS 变量也不会开启签名。

## 获准后的操作

安装、启停和卸载都需同时传 `--apply` 并设置 `A9_RUNNER_APPLY=YES`。实盘的安装、启动、重启和卸载还必须明确传 `--live`，安装前先核准登录时自动启动的范围。

| 操作 | 行为 |
|---|---|
| `install` | 先检查配置，再向 `~/Library/LaunchAgents/lat.a9.runner.plist` 写入新文件。拒绝覆盖。配置下次登录自动启动，当前会话不启动 |
| `start` | 比对 plist 和配置，只执行一次 bootstrap，由 RunAtLoad 启动 |
| `status` | 查询当前用户 launchd；默认不读配置文件、不访问网络。加 `--check-config`（实盘再配 `--live`）时额外检查配置、文件权限与 Acton 版本；不查询健康端口或 D1 心跳 |
| `stop` | 从当前会话卸载进程，保留 plist。下次登录仍将启动 |
| `uninstall` | 先停机，仅在已确认服务未加载且 plist 内容一致时删除本程序的 plist，保留凭据和日志 |
| `restart` | 仅用于已加载的服务，先核实在途交易和租约，避免打断出账 |
| `recover` | 提供只读核对步骤，可读取隔离账本的心跳和出账状态 |

暂停接单时保留已付订单追踪和履约能力。心跳失效时先查 `~/Library/Logs/a9-runner/runner.err.log`，再按确定性 queryId 查链。`BROADCASTING`、`SENT` 或结果不明时禁止手工补发。恢复后核对至少三轮心跳、库存、退款准备金和逐笔对账。已广播的交易无法靠停机撤回。
