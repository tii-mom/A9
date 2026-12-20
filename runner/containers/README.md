# A9 v17.5 隔离 Runner

此目录只对应 `a9-v175-testnet-staging-runner`。默认模式为 `off`，不启动后台进程。现有 Web、Mini App 和 API Worker 无需改入口。这里的 `[[migrations]]` 只声明新 Worker 的 Durable Object 类，不对 D1 执行迁移。

## 本地构建和验收

从仓库根目录运行。需要 Node.js 24、Docker Desktop 及可用的 AMD64 模拟、Python 3、curl，并确保本地 Acton 1.1.0 项目库 `contracts/v17.5/.acton` 已存在。

```sh
node runner/containers/build.mjs
python3 -B runner/containers/tests/image-safety.py
node --test --test-concurrency=1 runner/containers/tests/*.test.mjs
python3 -B runner/containers/tests/drill.py
```

- 构建程序在临时目录按白名单复制依赖。可通过 `ACTON_ARCHIVE` 指定已下载的官方 Linux x86_64 安装包，仍强制校验 SHA-256。请勿把仓库根目录作为 Docker 构建上下文。
- 本地 D1 用例沿用后端的 Miniflare 解析逻辑。若本机默认安装的版本使用新版配置格式，可用 `MINIFLARE_MODULE` 指定兼容本仓库测试助手的本地模块。本次使用 3.20250718.3。
- 镜像检查会在临时目录读取镜像各层，并用无效测试数据确认敏感输入不会出现在失败日志里。不要把真实钱包交给测试。
- 演练使用 Docker 内部网络、临时内存账本和合成链上回执。两个实例争抢同一租约，主实例在模拟发货后主动异常退出。Docker 拉起后检查扫描游标、重复发送次数、回执及卡片，再停止并移除本次测试容器和网络。演练把链上观察时钟快进 310 秒，实际部署保持原来的观察期。
- 本地演练仅挂载测试程序和数据库结构到测试容器。镜像里没有测试发送器、测试数据库、主机钱包或 Cloudflare 管理凭据。

## 接入边界

容器只通过 `ledger.a9.internal` 访问私有 D1 通道，使用 Worker 的固定 `DB` 绑定。仅向这个受信 Runner 注册拦截器，不要将入口作为公共 API 或供其他 Worker 调用的通用 SQL 服务。探测模式仅允许查询测试网心跳行数。执行模式限制 SQL 种类及业务表，参数单独绑定，批量语句使用同一个 D1 batch。SQL 检查为额外防护，真正的访问边界是私有绑定和独立的隔离数据库。

单实例上限、固定名称的 Durable Object 和进程租约共同保护云端调度。进程租约与既有热钱包出账租约相互独立。旧 Mac 守护不参与新进程租约，严禁双端同时启用实盘。进程收到 SIGTERM 时拒绝新的发送，等待本轮结束后按所有者和代次释放租约。异常退出时等租约过期接管，结果不明的交易只查回执。

## 获得后续授权后才执行的云端步骤

1. 核对 `staging.mjs` 与隔离配置的网络、JettonMaster、热钱包、收款钱包和储备门槛，核对内部补款配置。D1 必须是 `f3f4a51d-0418-4ff8-b490-f75092ca151a`。运行 `node runner/containers/build.mjs --prepare` 准备 Wrangler 的专用上下文。它拒绝复用已有目录，每次构建前先核实并移走旧的生成目录。
2. 仅对新 Worker 单独使用 `wrangler.staging.toml`。先设 `RUNNER_MODE=probe`，不提供钱包和 TonCenter 凭据。验证私有探测、冷启动、停止后的自动恢复、无公共路由、无新增业务心跳。确认容器实例可写临时内存目录，测试网 HTTPS 拦截证书可被 Node 和 Acton 信任。建议先用不含签名材料的专用只读检查验证这两项。
3. 实盘接管需另行授权。专属 Worker Secrets 只需单个测试热钱包的 Acton TOML 和测试网 TonCenter 凭据，对应 `A9_ACTON_WALLET` 和 `TONCENTER_API_KEY`。禁止上传整份本机钱包文件，禁止使用镜像构建参数传入凭据。容器只在运行时使用权限 0600 的内存文件，退出时清理。不给容器 Cloudflare 管理权限。
4. 切换前确认没有不明出账、扫描游标完整、退款储备充足。先停 Mac 的自动拉起，再等旧 Runner 退出并确认租约已释放。固定扫描起点 `1797727755`，沿用库中已有游标。切换新 Worker 前先进入 off 并确认探测实例已停。执行模式同时要求 `RUNNER_MODE=live` 和 `RUNNER_CONFIRM` 精确等于独立 Runner 项目名。
5. 验收只有一个有效 LIVE 心跳，检查签名地址、储备、队列及告警。经单独授权再做一笔青铜订单和一笔退款，核对链上回执及账本，观察 48～72 小时。回退时先关云端调度并确认实例和租约均已退出，核查未决交易后才恢复 Mac。

[Cloudflare 私有绑定](https://developers.cloudflare.com/containers/configuration/workers-connections/) · [容器控制接口](https://developers.cloudflare.com/containers/api/durable-object-container/) · [出站网络与证书](https://developers.cloudflare.com/containers/configuration/outbound-traffic/)
