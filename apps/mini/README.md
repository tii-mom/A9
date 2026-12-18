# A9 小程序（mini）

- 与官网共用 `packages/pulse` 应用主体（`js/`、`index.html`、样式、`bundle/` 演示与 `*.mjs` 构建脚本），不单独维护业务源码；入口形态为 Telegram Mini App。
- 正文素材在 `packages/protocol`：`a9.json`、`tonconnect-manifest.json`、`assets/token/a9-token-2048.png`、`terms.html`、`privacy.html`、`greenpaper-source.html`。
- 构建（在仓库根目录，输出到全新目录）：

  ```sh
  node packages/pulse/build.mjs && node packages/pulse/build.mjs --check
  node packages/pulse/release.mjs --network mainnet --surface mini --out <新目录>
  node packages/pulse/demo.mjs mini <新目录>
  ```

- 主网 mini 包额外携带 `a9.json`、`tonconnect-manifest.json`、`assets/token/a9-token-2048.png` 三个跨域静态元数据文件；元数据 URI 域名为 `https://app.a9.lat`。`app.json` 仅记录本端配置，不代表已部署上线。
- 网页入口为 `https://a9.lat`；本仓库不保留长期测试网、测试网账号站（旧 `v174-account`）与旧兼容站子项目。
