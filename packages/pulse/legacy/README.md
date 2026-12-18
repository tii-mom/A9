# 迁移时排除的旧测试用例

以下用例依赖旧 A9mini 仓库（`ops/`、`worker/` 或测试网/账号子项目）中未迁入本仓库的文件，无法在新仓库按原安全断言成立。按迁移要求不伪造通过、不放宽断言，移出默认测试范围（`node --test packages/pulse/*.test.mjs` 不再运行）。其余核心测试（build / demo / release / pwa / preview / serve / entry-cost / illustrated / mainnet-disclosure / vault-* 等）保留并通过。

1. **`mainnet-disclosure.test.mjs`：`v17.4 C full-pool and low-participation example integers match PoolLedger and GRAM attachment floors`**
   - 原因：依赖旧仓库 `ops/v174/codec.mjs` 的 v17.4 fixture 编解码器（`minimumAttachedRaw`，其本身又依赖旧 `worker/src/ton-cell.mjs`）。新仓库未迁入 `ops/v174`，合约目录为 `contracts/v17.5`。该用例中 `PoolLedger` 相关断言与 GRAM 附款下限（0.22 / 0.34 GRAM）属于旧 v17.4 C 规则核对，不再作为默认门禁。
   - 保留情况：同一文件的主网/测试网绿皮书与条款正文披露用例、中英/明暗/移动与桌面浏览器用例均保留并通过；正文中的 0.30 / 0.22 / 0.34 GRAM 披露仍由这些用例校验。

2. **`release.test.mjs`：`mainnet mini keeps the frozen token URI ...` 中对旧部署包的断言**
   - 原因：旧用例读取 `ops/deploy-console/bundle-mainnet-v17.json` 并断言 `metadataUri === 'https://app.a9.lat/a9.json'`。新仓库不包含旧部署包。
   - 处理：该用例的 worker 安全行为断言（仅放行三个静态元数据文件、跨域头缺失时 502、POST 405、其他路径 404）全部保留；元数据 URI 断言改为读取迁入 `packages/protocol` 的 `a9.json` 与 `tonconnect-manifest.json`（`manifest.url === 'https://app.a9.lat'`、`token.image === 'https://app.a9.lat/assets/token/a9-token-2048.png'`），`release.mjs` 的 `addMainnetMetadata` 仍在导出时强校验令牌元数据与图标摘要。

3. **`pwa.test.mjs` 与 `release.test.mjs` 中的 `releaseAccount` / 独立测试网账号站断言**
   - 原因：按迁移要求移除 `releaseAccount` 导出及其依赖的 `../a9-mini-app` 钱包 SDK 与 `../worker/src/...` 测试网账号模块；`v174-account/` 目录不迁入。
   - 处理：两个测试文件中仅删除账号站分支（`account` channel、旧金库账号构建对比），保留 demo/testnet/mainnet 的 PWA 安装、CSP 与公开早期读取断言。
