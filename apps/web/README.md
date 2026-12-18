# A9 官网（web）

- 与 Telegram 小程序共用 `packages/pulse` 应用主体（`js/`、`index.html`、样式、`bundle/` 演示与 `*.mjs` 构建脚本），不单独维护业务源码。
- 正文素材在 `packages/protocol`：`a9.json`、`tonconnect-manifest.json`、`assets/token/a9-token-2048.png`、`terms.html`、`privacy.html`、`greenpaper-source.html`（官网绿皮书正文来源）。
- 构建（在仓库根目录，输出到全新目录）：

  ```sh
  node packages/pulse/build.mjs && node packages/pulse/build.mjs --check
  node packages/pulse/release.mjs --network mainnet --surface web --out <新目录>
  node packages/pulse/demo.mjs web <新目录>
  ```

- 网页入口为 `https://a9.lat`（主网官网构建会启用 canonical、`sitemap.xml` 与 `share/` 分享图）；`app.json` 仅记录本端配置，不代表已部署上线。
- 本仓库不保留长期测试网、测试网账号站（旧 `v174-account`）与旧兼容站子项目。
