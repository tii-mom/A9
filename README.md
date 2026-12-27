# A9

> **2026-12-21 已切换为纯 TON 24 词正式新地址，旧 MULTICHAIN 地址已废弃。** 见[角色地址与三条铁律](docs/02-主网角色地址确认-v17.5.md)。

主网冻结五个钱包和一个 2-of-3 多签合约。仅 `presaleHotWallet`（V4R2）接入生产 Runner。五步部署仅由业主用外部钱包逐笔扫码确认。扫码签名与回执衔接核验通过前，停在未签名计划，禁止使用旧签名文件或导入部署钱包。

A9 是基于 TON 的「涨价解锁 / Price-Unlock」协议。本仓库是 A9 的**独立正式候选**：v17.5 四合约、Pulse 双端（官网 + Telegram 小程序）、Cloudflare Worker/D1 后端、Cloudflare Container 发货 Runner、运营与恢复工具，均可脱离旧的 `A9mini` 单独安装、构建、测试和运维。

**状态（2026-12-19 第三轮修复后）：本地工程修复已完成并提交；生产配置未核验/占位符未替换、主网五步未签名广播、真实小额联验未通过、未对公众开放。所有业务开关默认关闭；未执行任何 Cloudflare 写/删/部署/切域、密钥注入、真实 D1 导出、真实主网签名/充值/铸币/注资/弃权、真实资金测试、真实 Telegram/launchd 或业务开放。**

**2026-12-18 晚主网部署前修复**：canonical 参数/预算（`docs/20`）、五步计划 v2（新 planHash 见 `docs/02`）、逐笔签名/授权/提交/回执工具（`operations/v175-mainnet-exec.mjs`，手册 `docs/81`）、Cloudflare 清理执行单（`docs/78`）与运营审计（`docs/79`）。真实主网仍未签名/广播，充值/签名/删除/部署都需单独授权。

**2026-12-19 第二轮独立验收后修复**：P0-01～P0-04 已修（真实 getter 解码 + `mintable` 语义；签名 BOC 与计划逐项绑定；回执必须真实交易证据 + 后置状态；并发锁/写前日志；**该轮及第一轮计划均已作废**）；D-01 三阶段预检、D-02 交易包清单/校验与 `A9_LIVE_FUNDS_ENABLED` 总闸、D-03 宝箱销售款入 `teamWallet`、D-04 行情/开轮工具、D-05/D-06 阈值与新增支付前闸见 `docs/83`～`docs/87`；D-07～D-15 的决策清单见 `docs/88`/`docs/89`。最终结论、证据与最小下一步授权：**`docs/90-第二轮结论与独立复验索引-20261219.md`**。仍未执行任何主网签名/广播、充值、Cloudflare 写入/删除、Pages/Worker 部署、密钥注入或开放开关。

**2026-12-19 第三轮独立验收后修复（总入口 `docs/97-第三轮结论与独立复验索引-20261219.md`）**：P0-A/P0-B/P1-A/P1-B 主网执行器已重写修复（真实交易证据链 + 完整下游消息链；严格 journal/guard/锁与状态机；`reconstruct` 只读重建；CLI JSON/退出码 0/2/3/4/5/6；旧 planHash `2c19e858…` 仍作废，**该轮计划仅供历史审计**），提交 `d3d02d6`。D-12 新人第 11 轮卡已解耦（`docs/92`）；D-03 退款准备金/D-10 卡类 A9 责任核算已完成技术实现（`docs/93`）；D-07/D-13/D-15 运营入口、渠道边界与定时化（`docs/94`，含 `operations/ops-console.mjs`、`ops-scheduler.mjs`）；D-08/D-09/D-14 前端一致性/邀请分享（`docs/96`）与 D-04 真实数据复核入口（`docs/95`）；Cloudflare 第三轮只读盘点与授权单见 `docs/91` 与 `release-evidence/cloudflare-20261219/`。五制品已重建，新清单 `release-evidence/v175-20261219-r3/`（交易双端更新，只读三端未变）。**本轮仍未发生任何真实主网签名/广播/充值、Cloudflare 写/删/部署/切域、D1 导出、密钥注入、真实 Telegram/launchd 或业务开放。**

## 1. 从零安装

前置：Node ≥22（CI 用 24）、Python 3、Acton 1.1.0（`~/.acton/bin`）、pnpm 11.x（可用 `corepack enable` 或 `npm i -g pnpm@11.25.0`）。不需要 A9mini。

```sh
git clone <本仓库地址> A9 && cd A9                 # 本机交付路径：~/Desktop/A9
corepack enable
pnpm --dir .github/ci-tools install --frozen-lockfile --ignore-scripts
export PATH="$HOME/.acton/bin:$PATH"
node verify.mjs --long                             # 唯一入口：预检+扫描+双端+后端+合约长期+运维测试
```

`verify.mjs` 以每个子命令的真实退出码判定，汇总写入 `output/verify-summary.json`。本机结果见 `docs/50-验收与测试证据.md`。
`npm run verify` 与 `npm run verify:long` 是同一入口的 npm 别名；`npm run verify:ops` 只跑运维与跨模块测试。

## 2. 本地运行双端演示

```sh
node packages/pulse/demo.mjs mini output/pulse-demo-mini
node packages/pulse/demo.mjs web  output/pulse-demo-web
python3 -m http.server 4388 --bind 127.0.0.1 --directory output/pulse-demo-mini
python3 -m http.server 4412 --bind 127.0.0.1 --directory output/pulse-demo-web
```

- 小程序：`http://127.0.0.1:4388/#/round`；官网：`http://127.0.0.1:4412/#/round`。
- 演示使用模拟数据，不证明余额/到账；主网发布包用 `node packages/pulse/release.mjs --network mainnet --surface web|mini --out <全新目录>` 生成，默认是只读壳 + 真实数据契约。
- 钱包交易能力使用独立候选入口，不能通过 URL 把只读包切换为签名包：

  ```sh
  node packages/pulse/transactions.mjs --surface web  --out output/review-web
  node packages/pulse/transactions.mjs --surface mini --out output/review-mini
  ```

  Telegram 候选使用钱包 GRAM 支付，不接入 Stars；新增支付由 `A9_TELEGRAM_GRAM_CHECKOUT_APPROVED` 单独批准且默认关闭。网页与 Telegram 新支付都需受信任部署配置、显式批准、Runner 心跳、新鲜链状态和账本健康检查。
- 实拍截图与哈希在 `output/screenshots/`（被 `.gitignore` 排除，不作为仓库交付物）。

## 3. 目录

| 目录 | 内容 |
|---|---|
| `apps/`、`packages/pulse/`、`packages/protocol/` | 双端入口、共享 Pulse 应用主体、主网元数据与双语正文 |
| `contracts/v17.5/` | 最终四合约、91 项测试、ABI、固定产物哈希与 `verify.sh` |
| `backend/` | Worker、D1 基线生成器 `db/build-baseline.mjs`+`db/seed.sql`、历史迁移、v17.5 适配层 `src/v175/`、约 964 项测试 |
| `runner/` | Mac 发货/退款守护进程的安装、启停、恢复与隔离演练（默认只打印计划） |
| `operations/` | 预检、备份/还原、对账、监控告警、应急手册、预算与上线顺序、密钥扫描 |
| `tests/`、`docs/` | 跨模块一致性验证、架构/上线/值班/安全/验收手册 |

## 4. 常用命令

```sh
node operations/preflight.mjs --config operations/config/mainnet.example.json
node operations/secret-scan.mjs --git
node operations/reconcile.mjs --db <本地 sqlite> --json
node operations/monitor.mjs --config operations/config/mainnet.example.json --db <库> --chain-state <快照> --state output/monitor-state.json
node operations/daily-report.mjs --config operations/config/mainnet.example.json --db <本地 sqlite> --chain-state <快照> --last-backup <备份目录>
node operations/drill-flow.mjs
node backend/db/init-local.mjs --out output/new.sqlite   # 新文件必须不存在
node backend/db/init-local.mjs --prepare                 # 只生成首迁移，不执行远端变更
node operations/emergency.mjs --action pause-new-orders
node operations/launch-budget.mjs --config operations/config/mainnet.example.json
node operations/mainnet-wallet-state.mjs --config operations/config/mainnet.json --out output/mainnet-wallet-state.json   # 只读主网余额/状态
node operations/v175-mainnet-exec.mjs status                      # 只读五步主网状态；签名/广播/恢复见 docs/81
node operations/v175-mainnet-exec.mjs recover --step 1 --json      # 异常恢复/回执证据；退出码见 docs/81 §2.8
node operations/ops-console.mjs health --json --read-token-file <OUTSIDE_REPO_600_FILE>   # D-07 只读健康/告警状态（可选）
node operations/refund-reserve.mjs --json                          # D-03 退款准备金只读核算（本地/快照）
node operations/open-round.mjs report --example first --out output/d04-review-examples/first   # D-04 离线开轮复核页（不联网/不发送）
node operations/cloudflare-inventory.mjs --json                    # Cloudflare 只读盘点（Wrangler OAuth；不写/不删）
node runner/a9-runner.mjs status
bash contracts/v17.5/verify.sh --long

# 生产预检（需要私有配置；缺失时失败；只是本地格式检查，不证明线上资源归属）
node operations/preflight.mjs --production --config operations/config/mainnet.json --wrangler backend/wrangler.production.toml
```

## 5. 阅读顺序

1. `docs/00-交付总览.md`：一页交付结论与待决事项。
2. `docs/10-架构与资金流.md`、`docs/40-合约v17.5升级与ABI适配要点.md`。
3. `docs/20-上线顺序与最低GRAM预算.md`、`docs/70-GitHub与Cloudflare上线准备.md`。
4. `docs/30-单人运营值班与应急预案.md`、`docs/60-安全边界与残余风险.md`。
5. `docs/50-验收与测试证据.md`：测试、独立审查、截图与未覆盖项。
6. `docs/78-Cloudflare清理执行单-20261218.md`、`docs/79-单人运营与全功能上线验收审计-20261218.md`、`docs/81-主网五步执行与签名手册-v175.md`：本轮清理准备、运营审计与逐笔签名手册。
7. **`docs/97-第三轮结论与独立复验索引-20261219.md`（第三轮总入口/最终交接）**：P0-A/B、P1-A/B、D-12、D-03/D-10、D-07/D-13/D-15、D-08/D-09/D-14、D-04、Cloudflare 只读盘点与授权单、提交/测试/未验证项/十问答案。分项：`docs/92`（D-12）、`docs/93`（D-03/D-10）、`docs/94`（D-07/D-13/D-15）、`docs/95`（D-04 真实数据与复核）、`docs/96`（D-08/D-09/D-14 前端）、`docs/91`（Cloudflare 第三轮）、`docs/81`（执行器第三轮手册）。
8. `docs/90-第二轮结论与独立复验索引-20261219.md`（第二轮历史入口）：P0-01～04、D-01～15、Cloudflare 第二轮状态、证据路径；分项 `docs/83`～`docs/89`。
9. `docs/80-依赖来源与许可证.md`：锁定依赖的来源、版本和许可证。

## 6. 边界

- [主网角色配置](operations/config/mainnet.roles.v175.json)只记录公开信息。`operations/config/mainnet.example.json` 是占位样例。严禁提交钱包文件或凭据。
- `backend/wrangler.toml` 的 7 项业务开关与前端 `liveFundsEnabled` 默认关闭，名单/心跳守卫生效；URL 参数不能开启资金操作。
- 真实链上/云端操作须按 `docs/20` 与 `docs/70` 逐项获得业主授权；代码、测试、自动检查与文档本身均不构成授权。
