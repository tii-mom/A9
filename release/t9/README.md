# T9 起步奖励与账户联动

正式入口沿用 A9_TonBot 私聊按钮，主入口保留 A9。账户与起步奖励分开控制。默认只开放账户联动。

## 配置边界

- ship/bindings.json 是增量配置，保留现有 A9_AUTHORITY、T9_NAMESPACE、CAMPAIGNS、A9_T9_LINKS、DB 和机器人配置。房间 1 与 t9.lat 固定。双侧默认只关联账户，领取关闭。
- 两个私有 Worker 由 ship/signers-build.mjs 生成。分别独立注入各自的 Ed25519 签名密钥 REWARD_PKCS8（PKCS8 的标准 Base64）与 VERIFY_KEY（原始公钥的 Base64URL）。A9 公钥交 T9 复核，T9 公钥交两端核对。两个角色各用独立密钥，只签约定的账户、分配和登记回执。禁止使用钱包密钥。仓库只含空配置，键值由获授权的安全环境提供。
- A9_T9_REWARD_SENDER 是指定的奖励发放方公开主网地址，采用规范化原始格式。使用 A9 现有的代币主合约与 v17.5 核验服务。奖励发放需由受控发放方逐单处理，每笔 100 A9，转账备注为 T9: 加 32 位领取编号。只认对应收款钱包最终回执。核对只读链上信息，成功证据以不可变回执号缓存。查询失败或没查到收款回执时保留原登记，不能据此补发。这里不包含真实打款任务。
- 使用现有 0013 表。closed/prepare-closed.sql 首次锁定 t9.lat 与房间 1，并将总上限设为 100 份。仅首次配置时在领取关闭且无历史登记的条件下整批执行，核对两处各变更一行，重跑应为零行。release/starter.sql 供本地测试使用。
- closed/campaign.json 与 rounds.csv 记录活动规则。发放方为 A9 国库，预算 10,000 A9，按有效登记在外部钱包逐笔确认。closed/review-one.sql 供只读查单。待到账也占名额，状态不明先核原交易，不得重复发放。预算和资金来源的确认不代表开启领取或授权转账。

## 本地复现

使用独立目录，包含本候选的 A9、指定的 T9 与 product 共享素材。使用 Node 24 和锁定的工具依赖，预先备好 Chromium。以下命令从联合目录执行，输出目录须为空或不存在。测试模拟身份和资金，不载入生产密钥。

~~~sh
shasum -a 256 -c A9/release/t9/inputs.sha256
cp -R A9/release/t9/ship A9/release/t9/finish A9/release/t9/release .
cp A9/release/t9/product/* product/
mkdir -p tmp output/playwright evidence
export NODE_PATH="$PWD/A9/.github/ci-tools/node_modules"
export TMPDIR="$PWD/tmp/"
node ship/site.mjs
node ship/edge.mjs
node ship/signers-build.mjs
shasum -a 256 -c A9/release/t9/outputs.sha256
(cd A9 && node release/a9/services.mjs output/services --check-baseline && node release/a9/web.mjs output/site --check)
node --test --test-concurrency=1 ship/*.test.mjs
~~~

T9 领取状态 CREDITED 仅指 A9 已登记，只有 delivery 为 DELIVERED 才表示钱包到账。交易双方仍分别读钱包余额。模拟付款和浏览器脚本只用于验收。
