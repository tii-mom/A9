# 第二轮可复验证据（2026-12-19）

本目录只包含**公开可复验的清单与未签名计划**，不含密钥、不含运行目录、不含任何部署/链上广播产物。

| 文件 | 说明 | SHA-256 / version |
|---|---|---|
| `v175-mainnet-deployment-plan.json` | 第二轮重新锁定的五步主网计划（`a9-v175-deployment-plan/2`） | planHash `a62241c69e5178179ce3d2e0e42681880e5afb7127aada2fd49950138b4edab3`；文件 SHA-256 `ee6c8904e2f0beb3025cf1d8d0ee667340cf18885de4b6a06d6b18495688f153` |
| `ro-web.manifest.json` | 只读官网 `readonly-web`，version `489aec1d4b620a35` | treeSha256 `489aec1d4b620a35d1ab008cee267971bf7c42eaacb8e0c3ada45fe6beab0a48` |
| `ro-mini.manifest.json` | 只读 mini `readonly-mini`，version `9802a45b82a046cf` | treeSha256 `9802a45b82a046cf2c45caac23ad9610b2c9b32eb932211a937c82926815e0fa` |
| `ro-test-mini.manifest.json` | 测试网只读 mini `readonly-testnet`，version `38dc42a59fa3148f` | treeSha256 `38dc42a59fa3148f33e6227b40a1b4699f47817b44fdcdab8f4072ccfa9d3f1d` |
| `tx-web.manifest.json` | 交易网页 `transactions-web`，version `e7c2b21c42fe4c60` | treeSha256 `e7c2b21c42fe4c6087f12964ca41f27d27a03f26b001c08ceba22b9a3e4a92f0` |
| `tx-mini.manifest.json` | 交易 mini `transactions-mini`，version `9632d6bf5f7d3fc2` | treeSha256 `9632d6bf5f7d3fc2c591b1ffa78ca45196080e30c6b4149595f5f386dbff6438` |

## 复验

```sh
# 计划（离线；不联网、不签名）
node operations/verify-v175-deployment.mjs --bundle release-evidence/v175-20261219/v175-mainnet-deployment-plan.json

# 制品：重建后对照清单（out 为全新目录；构建不联网、不部署）
node packages/pulse/release.mjs --out output/check/ro-web --network mainnet --surface web
node packages/pulse/verify-release.mjs --dir output/check/ro-web --manifest release-evidence/v175-20261219/ro-web.manifest.json
node packages/pulse/transactions.mjs --out output/check/tx-web --surface web
node packages/pulse/verify-release.mjs --dir output/check/tx-web --manifest release-evidence/v175-20261219/tx-web.manifest.json
node packages/pulse/transactions.mjs --out output/check/tx-mini --surface mini
node packages/pulse/verify-release.mjs --dir output/check/tx-mini --manifest release-evidence/v175-20261219/tx-mini.manifest.json
```

清单是**整树内容哈希**（逐文件 SHA-256 排序后聚合），不含时间戳/主机路径；同一源码（本目录所在提交）重复构建应得到相同 `treeSha256`/`version`。若重建版本不同，先确认检出提交与 `docs/90` §5 一致，再比较 `verify-release --json` 的 problems；**不得直接发布未核对版本**。

对应源码提交、测试结果、未验证项与最小下一步授权：`docs/90-第二轮结论与独立复验索引-20261219.md`。
