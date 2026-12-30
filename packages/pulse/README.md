# A9 Pulse v9 双端前端

> **新仓库路径说明（A9）**：Pulse 双端源码位于 `packages/pulse`；令牌元数据、条款/隐私正文与绿皮书来源素材位于 `packages/protocol`（`a9.json`、`tonconnect-manifest.json`、`assets/token/a9-token-2048.png`、`terms.html`、`privacy.html`、`greenpaper-source.html`）。旧 A9mini 的测试网、独立测试网账号站（`v174-account`）与旧兼容站子项目不在本仓库，`releaseAccount` 等仅测试网账号能力已移除；工具依赖位于 `.github/ci-tools`。下文中的旧路径、旧链接与命令前缀仅作历史说明，在本仓库执行时请把 `a9-pulse/` 换成 `packages/pulse/`。被排除的旧测试用例见 `legacy/README.md`。

小程序和官网共用此目录的源码。公开页面只读。[独立测试网账号站](../ops/testnet-account/README.md)单独构建新版金库，仅验证本人登录和查询。支付、发卡、锁仓、领取和战队结算均未开放。显示金额和个人钱包到账须分别验收。

## 本地查看

在仓库根目录按[工具版本](../README.md#常用验证命令)安装锁定依赖。运行 `node a9-pulse/preview.mjs`，打开[小程序](http://127.0.0.1:4390/#/round)和[官网](http://127.0.0.1:4391/#/round)。仅监听本机。两个端口均经独立托管的只读站读取[共享测试网合约](../ops/readonly-testnet/toncenter-state.mjs)，不能用来核对[独立快速轮](../docs/53-独立测试网与到账核对.md)的开轮或到账。按 Ctrl+C 停止。修改源码后重启。

## 手机端和添加到主屏幕

- 手机宽度的小程序演示包在冲关首页突出 A9 目标价和通关条件。可用卡数、每轮次数限制、费用和扣减比例紧邻「选择冲关卡」。点选卡只打开选择器。点「本轮详情」查看完整预算、锁仓总量和往期战报，也可试玩、阅读规则或前往战队。点「行情」查看模拟现价和完整图表。
- 金库首页保留余额、隐私开关、记录和领取状态，点「金库详情」查看持卡和凭证。市场按[秘境 V10.0 奖表](../../docs/blind-box-v3.md)显示每种组合的概率、A9、冲关卡及含发货费总额。脉冲、共振、跃迁、奇点直发 T5 的概率依次为 0%、0.1%、0.5%、3%。每次只开启一个，收好后可继续开启本单下一个。金库开启记录可筛选概率不高于 7% 的「精彩时刻」，也可回看或保存对应的标准回放。内容较多的交易、合成和订单可翻页。展开图表、详情、放大文字时仍可滚动。官网演示版沿用原有布局。公开只读页点「查看本轮锁仓和奖池」核对完整数字。测试网时间和正式规则分列。
- 同一份小程序演示在电脑宽屏并排展示行情和冲关卡，关闭图中目标线时仍保留目标价。金库直接展示持卡与凭证，市场按窗口宽度排成多列秘境。切换语言、横竖屏时保留正在核对的订单，重新排序、筛选或切换市场分类后从第一页开始。
- 小程序演示导出时根据脚本和样式的内容生成版本号。入口、预加载、延迟加载模块和两份样式共用该版本。更新后重新打开页面即可获取对应文件，已打开的旧页面需刷新。
- 绿皮书在手机封面提供「如何参加」「怎样通关」「何时可领」三个入口。演示和公开阅读页在导出时由 `withReadingLinks` 添加导航，独立 C 审阅稿保留原来的双语正文和校验值。
- 安装入口在演示版的「演示账户」或只读页的「数据来源」中。使用 HTTPS 访问对应包。iPhone 在 Safari 的分享菜单选择「添加到主屏幕」，Android 在 Chrome 的菜单中选择「添加到主屏幕」或使用浏览器提供的安装按钮。Telegram 内请先在外部浏览器打开。局域网 HTTP 适合预览，不能用于验收完整安装流程。
- `pwa.mjs` 生成各环境独立的名称、标识、图标和竖屏启动图声明。启动地址始终是本站根路径，不保存启动参数。演示、只读与独立账号环境分别验收，账号站不带安装入口。没有注册 Service Worker。安装不会新增离线钱包、行情、订单、配置缓存或离线交易能力。
- 回归时运行下方 Pulse 测试以及 `node --test --test-concurrency=1 a9-pulse/v174-account/*.test.mjs a9-pulse/v174-docs/*.test.mjs`。在实际设备上另查安装、独立窗口、键盘遮挡、切换前后台、Telegram 及钱包返回。恢复时回到对应终端此前已核对的完整包，已安装的桌面入口可在设备上移除。

## 双端微交互

- 按下按钮约 90 毫秒，松手后约 220 毫秒归位。主导航、市场分类和交易选项共用 `js/primitives.js` 的指示标记。切换只改变标记的位置，链接和键盘焦点仍由路由管理。按下秘境时只移动商品图和阴影，价格保持原位。
- 演示选卡只移动卡面，卡槽、锁仓本金和两种损失立即更新。库存来源相同且没有编号和购买记录时，在本金下方统一标注来源。混合来源、带编号或买入的卡保留逐张说明和原有选择器。金库点眼睛时立即切换数字可见性，动效只作用于图标。
- 新动效遵循系统「减弱动态」。回归时在 320 像素英文界面连续加入 T1、T2、T3，再移除中间的 T2，检查第三行按钮可点、卡槽位置和本金。切换金库隐私后用键盘快速切换市场标签，确认焦点跟随当前选项。

## 构建和回归

演示用的 `bundle/` 由锁定版本的 esbuild 在本地生成，Git 只保存源文件。全新检出后如要直接托管源码目录的 `index.html`，先在仓库根目录运行 `node packages/pulse/build.mjs`。独立导出 `demo.mjs` 和主网交易包均不依赖该目录。已有演示包如果过期或缺文件，`--check` 仍会报错。

```sh
node packages/pulse/build.mjs
node packages/pulse/build.mjs --check
node --test --test-concurrency=1 packages/pulse/*.test.mjs
mkdir -p output
node packages/pulse/release.mjs --network testnet --surface mini --out output/pulse-mini
node packages/pulse/release.mjs --network testnet --surface web --out output/pulse-web
node packages/pulse/serve.mjs --dir output/pulse-web --port 4392
```

- `release.mjs` 是双端发布入口。每次使用全新目录。网络和终端在构建时固定。测试网使用独立只读站，主网构建只用于本地离线核对，部署前仍需按[上线手册](../ops/MAINNET_LAUNCH_RUNBOOK.md)分波次验收。只交付对应输出目录，包括 Pages 的 `_worker.js`。禁止把源码目录、根目录、演示包、旧版站点或临时预览域名作为发布物。
- `js/live.js` 和 `js/public-data.js` 仅使用 `GET /api/config` 和 `GET /api/rounds`。直达战队说明页时，只有手动查看数据来源或切到其他业务页才开始读取。进入战队时停止自动轮询。其他页面首次读取由带内容摘要的页面头部脚本提前发起，应用只接收一次，切到后台即废弃。公开页不转发 Cookie，不读取个人资产。过期、网络不符、轮次不一致和断网时清除数据。时间显示为 UTC+8，倒计时依据轮次响应。首页显示开轮基准价、目标价和剩余总池。暂无实时行情或逐时顺序时，图表只比较已知的达标次数或锁仓量。
- 小程序的条款和隐私页、官网已有双语正文仍是发布输入。Pulse 双端以「绿皮书 / Greenpaper」展示，小程序与官网均有页首入口。主路径为 `/greenpaper/`，历史 `/redpaper/` 和 `/rules/` 保持可用。正文使用固定 1,000 A9 示例。旧页面、示例计算器和交易脚本均不进入发布包。旧站代码仍用于核对接口、钱包守卫、历史链接和回退。
- 绿皮书由 `reader.mjs` 和 `greenpaper.css` 在构建时生成。第 1 章切换示例的最后一小时，对照 7 次与 8 次达标。第 2 章按第 4 章的 5,000 A9 示例奖金比较结算、满 7 天和满 14 天的累计解锁量，不含本金。交互使用原生折叠控件，无需运行脚本。图形支持减弱动态，滚动动画依浏览器支持启用。
- `/terms.html` 和 `/privacy.html` 沿用小程序的中英正文和章节链接。由 `policy.mjs` 编排，正文结构、损失比例或 Cookie 期限不匹配时会中止构建。更新原文后需人工核对两种语言、各段小标题和摘要。演示版从账户进入，只读版从页脚进入。
- 绿皮书和两份文档共用 `reader.css` 和导航。文档之间的链接保留语种和主题，例如 `/terms/en-light/#section-2`。页面内的临时切换不写入浏览器存储，刷新文档时以当前网址为准。
- `index.html`、`js/boot.js` 和本地生成的 `bundle/` 是交互演示。仅用于比对第九版视觉、操作、双语及金额边界。模拟数据不能作为线上凭证。演示包禁止联网，发布包不包含演示入口，网址参数无法切换。
- `release.test.mjs` 对四种构建逐字节复验并核对资源和代理。浏览器回归使用临时本机服务，固定模拟响应并检查换轮、断网与过期。真实环境须另行核对域名、上游、读链稳定性和钱包凭据。回退应恢复同一网络、同一端此前已核验的完整产物，随后复查页面与 API。

### 主网小程序域名

仅 `mainnet` 的 `mini` 包保留 [锁定部署包](../ops/deploy-console/bundle-mainnet-v17.json) 指定的 `https://app.a9.lat/a9.json`、`/tonconnect-manifest.json` 和 `/assets/token/a9-token-2048.png`。构建时检查小程序旧目录的代币标识、精度、域名、文档链接和图标摘要。三个静态文件允许跨域 GET，公开包仍不含钱包 SDK。切换域名前后分别核对三个网址返回 200、类型为 JSON 或 PNG、内容与构建产物一致且带 `Access-Control-Allow-Origin: *`，同时核对条款和隐私页。仅通过本地预览不代表线上可用。

## 双端模拟交互

本地导出采用 v17.4 C 演示规则。[演示数据](js/demo-data.js)假定用户池满额，前两轮均通关，分别锁仓 1,000,000 和 500,000 A9。第 3 轮预算为 2,874,743.326488706 基础额加 374,743.326488706 滚存。金库为方便观察逐秒解锁，使用单独的模拟时钟。仅 [demo.mjs](demo.mjs) 使用[演示文档](demo-docs.mjs)生成该版中英文绿皮书和条款，公开只读包仍按原协议展示。演示不能证明真实余额或钱包到账。

金库、市场顶部、账户和通知的个人资产摘要固定为两位小数。向下取值时显示 ≈，正数不足 0.01 显示 <0.01。点金库的金额看完整精度。可领数字按逐秒解锁的实际变化更新，账单、收付、费用和价格不使用摘要。公共奖池和锁仓统计为整数时省略小数。

金库的 USDT 估值只计算可用 A9。使用同一份演示行情及模拟汇率 1 USDT = 1 USD，按完整余额计算后四舍五入到分。可用 `?scene=million#/rewards` 核对大数，`?scene=unpriced#/rewards` 检查缺少报价时的显示。只读站没有实时 USDT 报价，不展示模拟估值。

在仓库根目录使用以下命令导出到两个新目录。两个预览分别在单独的终端启动。演示无需钱包，操作和余额在页面刷新后重置。小程序与官网都可从左上角进入绿皮书，窄屏显示书本图标，切换语言或主题后用「返回首页」带回选择。

```sh
mkdir -p output
node a9-pulse/demo.mjs mini output/pulse-demo-mini
node a9-pulse/demo.mjs web output/pulse-demo-web
python3 -m http.server 4388 --bind 127.0.0.1 --directory output/pulse-demo-mini
python3 -m http.server 4412 --bind 127.0.0.1 --directory output/pulse-demo-web
```

## 只读页与真实核对

- 只读冲关页在没有轮次或节点不可用时保留规则与战队说明。战队展示邀请绑定的截止时间，邀请人须在锁仓到账前或同一秒绑定。页面不接受绑定，也不读取私人记录。
- 测试网的锁仓、早期入账、冲价和解锁时间使用当前轮次与配置核对后的秒数。无法核实时显示待核验。正式规则另列。金库的 20% 与 80% 只划分奖金，本金另计。演示首次普通领取同时包含本金、即时奖励和已解锁的线性奖励。
- 轮次或配置过期即隐藏旧数值，分别在 1.5 秒、3.5 秒和 7.5 秒后复查，仍未恢复时每 15 秒再查。其他网络错误沿用 15 秒重试。核验成功后重置间隔。验收时分别模拟节点返回过期数据、空轮、断网和换轮。

## 正式官网（mainnet web）

- `node a9-pulse/release.mjs --network mainnet --surface web --out <新目录>` 生成正式官网候选：Pulse 桌面独立布局、v17.4 C 文案、只读筹备态，以及 SEO/分享与 301 规则。仍是本地产物，需按[生产配置方案](../ops/web01/pages-config.md)审批后才能替换现网。
- 官网专属差异只在该构建生效：`title`/description、canonical、`hreflang`、OG/Twitter、JSON-LD、`sitemap.xml`、`robots.txt`（含 Sitemap）、`share/a9-mainnet-1200x630.png`。测试站与主网小程序包保持 `Disallow: /`，不含 sitemap 与分享图。
- `_worker.js` 对 `http://` 与 `www` 返回 301 到 `https://a9.lat`，保留路径与查询；`/leaderboard`、`/me`、`/quest`、`/vault`、`/market`、`/team`、`/squad` 301 到对应 hash 路由。预览域和其他主机不跳转。
- 缓存：文档与代码 `public, max-age=0, must-revalidate`，字体 1 天，图片 5 分钟，`/api/*` 与错误 `no-store`；补 HSTS 与 `permissions-policy`。
- 503 归为 `SERVICE_NOT_READY`：主网筹备态显示规则摘要、重试、规则与绿皮书入口，不提示访客检查网络，不显示模拟余额；关闭的服务按 60 秒慢轮询。其他异常仍按过期、错网、超时、服务不可用分列。
- 本地回归：`ops/web01/` 下的 `browser-check.mjs`（92 例）、`webkit-check.mjs`、`synthetic-readonly.mjs`（合成正常/空轮/过期/错网/503）、`perf.mjs`、`switch-drill.mjs`。证据与哈希见同目录 `report.md`。

### 同时构建两个交易端

在仓库根目录运行 `node packages/pulse/transactions.mjs --surface both --out <新目录>`。
需要 Web 直购版本时增加 `--direct`。此开关不影响 Mini。输出目录下的 `web/`、`mini/` 各有独立清单，发布时仍按各自渠道核对。构建期间仅共享静态输入和钱包脚本，已有目录不覆盖。支持文件克隆的磁盘可共享相同内容的数据块，修改任一端的文件不会修改另一端。
