# A9 正式版本复现
在干净的仓库根目录使用 Node 24 和 .github/ci-tools/package.json 指定的 pnpm。目录必须为空或不存在，下面的脚本要求输出目录尚未创建。
```sh
pnpm --dir .github/ci-tools install --frozen-lockfile --ignore-scripts
node release/a9/web.mjs output/site --check
node release/a9/services.mjs output/services --check-baseline
```
网页和小程序分别生成在 output/site/publish/A9-first 和 Mini。web.sha256 是这两个目录中所有文件的发布清单。每次发布前独立核对差异，再更新清单。图标和分享图以版本库中的源文件为准，art 下保留设计模板。edge.mjs 固定正式静态来源和历史缓存版本，更新来源时需要保留旧版本映射。
服务端检查重建 API 和 Runner Worker。若在本地另备齐经过校验的 Acton 工具链并构建生产容器上下文，可追加 --runner-context 检查。链上合约和数据库迁移另有版本控制。任何密钥、在线绑定、订单和生产数据均在仓库外保存。
这些命令只生成文件，不能上线或打开交易。网页与小程序独立验证。报价、支付、到账与发货分开核对，钱包返回本身不构成发货依据。保留历史 SKU，保持 T9 入口隐藏。接单、开箱与自动发货的开关均由运营另行确认。
