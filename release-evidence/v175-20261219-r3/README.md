# 第三轮修复后的可复验制品清单（2026-12-19）

本目录是**第三轮（P0-A/P0-B/P1-A/P1-B + D-01～D-15 剩余修复）**的发布制品清单，不覆盖第二轮 `release-evidence/v175-20261219/` 旧清单。
所有文件均为**公开可复验的整树哈希清单**；不含密钥、运行目录、签名 BOC、journal、guard、Cloudflare 资源明细或任何生产数据。

主网五步计划参数**未改动**，planHash 仍为 `a62241c69e5178179ce3d2e0e42681880e5afb7127aada2fd49950138b4edab3`；可复验计划副本保持 `../v175-20261219/v175-mainnet-deployment-plan.json`（SHA-256 `ee6c8904e2f0beb3025cf1d8d0ee667340cf18885de4b6a06d6b18495688f153`），本轮未生成新计划。

| 制品 | kind | version | treeSha256 | 文件数 | 与第二轮相比 |
|---|---|---|---|---|---:|---|
| 只读官网 | `readonly-web` | `489aec1d4b620a35` | `489aec1d4b620a35d1ab008cee267971bf7c42eaacb8e0c3ada45fe6beab0a48` | 52 | 未变（只读前端源码未改） |
| 只读 mini | `readonly-mini` | `9802a45b82a046cf` | `9802a45b82a046cf2c45caac23ad9610b2c9b32eb932211a937c82926815e0fa` | 53 | 未变 |
| 只读测试网 mini | `readonly-testnet` | `38dc42a59fa3148f` | `38dc42a59fa3148f33e6227b40a1b4699f47817b44fdcdab8f4072ccfa9d3f1d` | 45 | 未变 |
| 交易网页 | `transactions-web` | `56ebeb2a0bea23bd` | `56ebeb2a0bea23bd97d3ffa1b7be2885e8dcb92bc930cb549ccc90e92857c0d6` | 54 | **已更新**（D-08/D-09/D-12 前端/D-13/D-14/D-03 文案） |
| 交易 mini | `transactions-mini` | `83fb423ecb4de010` | `83fb423ecb4de010398b6851291dd74259581bf9611bd05e99b30dfdeb7e7aba` | 54 | **已更新**（同上） |

旧交易制品 `e7c2b21c42fe4c60`（web）/`9632d6bf5f7d3fc2`（mini）只保留在旧目录作历史对照；**不得部署旧交易制品**。五个制品均由同一最终源码树重建并通过 `verify-release`（`ok:true`、`problems:[]`），重复构建 `treeSha256` 相同。

## 文件

- `ro-web.manifest.json`、`ro-mini.manifest.json`、`ro-test-mini.manifest.json`
- `tx-web.manifest.json`、`tx-mini.manifest.json`
- 计划副本：`../v175-20261219/v175-mainnet-deployment-plan.json`（未复制新副本，避免两份来源漂移）

## 复验（只读/离线；不部署、不联网写）

```sh
cd ~/Desktop/A9
# 计划仍唯一有效（planHash 见上；离线校验）
node operations/verify-v175-deployment.mjs --bundle release-evidence/v175-20261219/v175-mainnet-deployment-plan.json

# 重建 5 个制品（写 output/check，不部署）
node packages/pulse/release.mjs --out output/check/verify-r3-ro-web --network mainnet --surface web
node packages/pulse/release.mjs --out output/check/verify-r3-ro-mini --network mainnet --surface mini
node packages/pulse/release.mjs --out output/check/verify-r3-ro-test-mini --network testnet --surface mini
node packages/pulse/transactions.mjs --out output/check/verify-r3-tx-web --surface web
node packages/pulse/transactions.mjs --out output/check/verify-r3-tx-mini --surface mini

# 逐项对照本目录清单（全部应 problems=[]）
node packages/pulse/verify-release.mjs --dir output/check/verify-r3-ro-web --manifest release-evidence/v175-20261219-r3/ro-web.manifest.json --json
node packages/pulse/verify-release.mjs --dir output/check/verify-r3-ro-mini --manifest release-evidence/v175-20261219-r3/ro-mini.manifest.json --json
node packages/pulse/verify-release.mjs --dir output/check/verify-r3-ro-test-mini --manifest release-evidence/v175-20261219-r3/ro-test-mini.manifest.json --json
node packages/pulse/verify-release.mjs --dir output/check/verify-r3-tx-web --manifest release-evidence/v175-20261219-r3/tx-web.manifest.json --json
node packages/pulse/verify-release.mjs --dir output/check/verify-r3-tx-mini --manifest release-evidence/v175-20261219-r3/tx-mini.manifest.json --json
```

## 边界

- 制品**未部署**；Pages 项目拆分、Worker/Pages 关闭态部署、真实环境变量/密钥注入、Webhook 注册、域名切换均需单独授权（见 `docs/91`、`docs/94`、`docs/97`）。
- 前端验证为本地离线/Playwright stub/纯函数测试；真实 Telegram 客户端、真实钱包签名、真实剪贴板/分享、真实主网/生产 RPC 未验证（见 `docs/96`、`docs/97`）。
- 本目录不包含 `2026-12-18` 的旧只读制品清单或 Cloudflare 清理证据；Cloudflare 第三轮只读 inventories/授权清单在 `release-evidence/cloudflare-20261219/`。
