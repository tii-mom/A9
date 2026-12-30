# T9 入口和账户关联

这一版只开放 t9.lat 和 A9 账户确认。机器人默认按钮仍通往 A9。T9 使用私聊里的 Web App 按钮。授权由 A9 校验同一 Telegram 用户、钱包绑定及原会话，有效期不超过 15 分钟。A9 和 T9 分别拒绝奖励领取。此版本不使用发奖签名器。

## 复现联动版本

这里只存联动层和构建清单，T9 独立工程、共用 PWA 素材、正式数据库和部署配置分开保管。使用 Node 24 和 A9 锁定的工具依赖，在新的本地构建目录复现。目录下应有本提交的 A9、对应的 T9 工程，以及 product 下的共用 PWA 素材。输入版本见 inputs.sha256。

以下命令均从上述构建目录运行。目标目录必须没有此前的构建及同名联动文件。使用空白测试环境，禁止载入正式密钥。

~~~sh
shasum -a 256 -c A9/release/t9/inputs.sha256
cp -R A9/release/t9/ship A9/release/t9/finish .
cp A9/release/t9/product/* product/
mkdir tmp
export NODE_PATH="$PWD/A9/.github/ci-tools/node_modules"
node ship/site.mjs
node ship/edge.mjs
shasum -a 256 -c A9/release/t9/outputs.sha256
node --test ship/accounts.test.mjs
~~~

静态站和组合 Worker 的文件摘要见 outputs.sha256。线上只允许账户模式，起步奖励和奖励入账都保持关闭。验证时分别检查 A9 网页和小程序配置、t9.lat 首次访问与刷新、未登录状态以及旧试用入口。真实 Telegram 真机验收单列。
