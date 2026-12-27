# 默认测试集之外的旧仓库专测（legacy）

此目录文件是随 `worker/` 迁移过来、但**只属于旧仓库（A9mini）的测试网 / 青铜限测 / bronze-lab / 旧 a9-mini-app 兼容站 / 旧 v17.4 实验**的测试。
它们依赖新仓库中不存在的旧前端、旧 `ops/` 脚本或旧 `a9-pulse` 模块，无法在独立的 `A9/backend` 中成立；
按迁移约定从默认测试集中移除归档（`node --test tests/*.test.mjs` 不会收集子目录），**不是**为了放宽断言或跳过安全检查：

- 新版核心资金、安全、路由、会话、租约、订单、库存、审计、管理端、Cron、限流、备份恢复测试仍保留在 `tests/*.test.mjs`，全部通过。
- 旧文件中的断言代码保持原样归档；文件内的相对路径（如 `../../ops/...`、`../../a9-mini-app/...`）仍按旧仓库 `A9mini/worker/tests` 布局书写，仅作历史对照，不在默认套件中执行。

| 归档文件 | 原测试文件 | 移出原因 |
|---|---|---|
| `bronze-order-gateway.test.mjs` | `tests/bronze-order-gateway.test.mjs` | bronze-lab 本地隔离网关专测；依赖旧仓库 `ops/bronze-lab/server.mjs` 与旧前端 `a9-pulse/testnet-web/src/lib/checkout.mjs`（新仓库无对应模块）。青铜限测门禁 `bronze-launch-gate.test.mjs` 仍保留并通过。 |
| `iframe-frontend-flow.test.mjs` | `tests/iframe-frontend-flow.test.mjs` | 旧 `a9-mini-app` 兼容站前端流程；动态 import 旧仓库 `a9-mini-app/js/data.js`。同仓库 iframe bearer 会话行为由仍在默认集的 `iframe-bearer-sessions.test.mjs` 覆盖。 |
| `v17-unlock-parity.test.mjs` | `tests/v17-unlock-parity.test.mjs` | 旧 `a9-mini-app` 前端公式对照；依赖旧 `a9-mini-app/js/data.js`、`round-state.js`、`quest/vault-view.js` 及旧 `ops/scripts/lib/v15-core.mjs` 前端相关导出。 |
| `v17-ticket-rules.frontend-parity.test.mjs` | 自 `tests/v17-ticket-rules.test.mjs` 拆出的 2 个旧前端对照用例 | 对旧 `a9-mini-app/js/data.js` 与旧 `a9-official-web/app/js/data.js` 的 72 组报价公式对照。纯合约/规则测试仍保留在默认集 `tests/v17-ticket-rules.test.mjs`（5 项）。 |
| `v174-chain-reader.test.mjs` | `tests/v174-chain-reader.test.mjs` | 旧 v17.4 C 实验读链器测试；依赖旧 `ops/v174/codec.mjs` 与旧 `a9-pulse/v174-account/vault.mjs`。v17.5 合约布局与地址均已变化。 |
| `v174-pool.test.mjs` | `tests/v174-pool.test.mjs` | 旧 v17.4 实验池脚本测试；依赖旧 `ops/v174/pools.mjs`。 |
| `v174-reader.test.mjs` | `tests/v174-reader.test.mjs` | 旧 v17.4 实验流式读取测试；依赖旧 `ops/v174/samples.mjs`。 |

## 青铜实验环境

`bronze-order-gateway.mjs` 和 `bronze-lab-chain.mjs` 仅供 R39 本地模拟器使用。当前 Worker、服务端和默认测试均不调用这两个入口。保留上表中的原测试，正式青铜销售门禁及签名复核不变。需要对照旧版时，在仓库根目录用以下命令把原始文件导出到新目录。运行旧实验仍需上表中的旧项目依赖。

```sh
out=$(mktemp -d)
git archive 0729b7ee7c39aeeeba50eece0b197906b99c4559 backend/src/bronze-order-gateway.mjs backend/src/bronze-lab-chain.mjs | tar -xf - -C "$out"
```

## 其他迁移说明
- 旧 `ops/` 中仍被默认测试需要的**纯本地 fixture 工具**已复制并改路径到 `tests/helpers/ops/`（external-uptime-check、d1-backup-drill、migration-audit、local-candidate-migrations、card-supply-anchor、setup-tg-bot、v15-core、verify-candidate-config、market-oracle/collector 及其 fixture，以及作为文本 fixture 读取的 local-v17-candidate.mjs），文件头保留原语义，仅将 `worker/` 布局改写为新仓库 `backend/` 布局。
- 旧 `a9-mini-app/js/v15-tx.js`（含其 `v15-constants.js` 与 `ton-address.js` 依赖）仍被 `src/` 的签名复核模块实际 import，已按原文件名复制到 `src/vendor/` 并改为本地相对导入。
- 若后续需要恢复某个旧测试，应在新仓库提供对应的 `ops/` / 前端模块后再迁回默认集，不要通过放宽断言让它“变绿”。
