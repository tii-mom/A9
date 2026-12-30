# A9 正式版本复现
在干净的仓库根目录使用 Node 24 和 .github/ci-tools/package.json 指定的 pnpm。目录必须为空或不存在，下面的脚本要求输出目录尚未创建。
```sh
pnpm --dir .github/ci-tools install --frozen-lockfile --ignore-scripts
node release/a9/web.mjs output/site --check
node release/a9/services.mjs output/services --check-baseline
```
网页和小程序分别生成在 output/site/publish/A9-first 和 Mini。web.sha256 是这两个目录中所有文件的发布清单。每次发布前独立核对差异，再更新清单。图标和分享图以版本库中的源文件为准，art 下保留设计模板。edge.mjs 固定正式静态来源和历史缓存版本，更新来源时需要保留旧版本映射。
服务端检查重建 API 和 Runner Worker。若在本地另备齐经过校验的 Acton 工具链并构建生产容器上下文，可追加 --runner-context 检查。链上合约和数据库迁移另有版本控制。任何密钥、在线绑定、订单和生产数据均在仓库外保存。
这些命令只生成文件，不能上线或打开交易。网页与小程序独立验证。报价、支付、到账与发货分开核对，钱包返回本身不构成发货依据。保留历史 SKU。正式构建包含 T9 入口，CSP 和 PWA 互访按正式域名限制。A9 钱包菜单只接受后台下发的固定 Telegram 链接。入口联动与奖励领取分别控制，当前未开放 T9 真实奖励。联动源码和核验清单见 ../t9/README.md。接单、开箱与自动发货的开关均由运营另行确认。

## 性能版验收边界
- 生产打包同时构建两端，Web 保留直购与四个完整文档，Mini 使用独立客户端与按需浅色文档。相同静态资源可以写时复制，两份输出必须可以独立改动。双端页面都不加载跨站入口。
- 保留全部秘境、视频、旧单素材。普通模式在缺少 WebGL 时优先请求对应档位动画，慢加载保留回退。低动态直接准备结果。离开十秒后释放闲置图片与画布，下次进入可能重取素材。
- 只删除可由演示模板解释且未被正式页面引用的样式。邀请海报沿用商城图片的内容版本号，改图时版本必须随内容更新。
- 到账检查只用于既有七条语句的同批确认。第 11 至 53 轮的发卡额度校验仍要求同批冻结记录、当前订单、轮次与 S53 版本。不得将回执校验扩展成通用订单查询。重复确认或发卡不能增加余额或重复交付。
- 还原旧版本时，先保持接单和发货关闭。旧版 Runner 会拒绝上述两类确认，不能把旧版当作恢复营业的依据。仅前端回退时保留已修复的 Runner。

## 网页和小程序切换

保留当前正式入口的源码 prior-edge.mjs，使用两端新 Pages 不可变版本的 8 位 ID。以下工具只执行公开 GET 和本地文件生成。每次都用同一个 prior-edge.mjs 和同一份构建。不要用过渡文件当作下一次输入。工具拒绝覆盖已有输出。

1. 双端新站点上传后，运行下方 bridge 命令。逐个校验新首页、资源版本和文件内容。任何失败都先保留原入口。
2. 获得发布授权后先使用 bridge.mjs。首页不变，新旧版本的文件同时可用。
3. 再运行 promote 命令。复核源站和正式域名，间隔两分钟读两次旧首页与新旧资源。任一请求失败、文件摘要不符或首页提前变更，均停止切换。两分钟是本次采用的观察时间，单个地区的结果不能证明全球都已同步。
4. 通过后才能按发布授权使用 next-edge.mjs。核对双端首页、JS、CSS 和历史引用。需要回退首页时先使用 bridge.mjs，保留新页面引用的文件。保留所有旧来源。
5. 业务检查单独使用最后一条命令，按配置、轮次、健康的顺序读取。不要与其他强制刷新脚本并行。失败时记录时间、接口、状态码、可用的错误代码和 Cloudflare 请求编号。真实故障仍然阻止放行。

~~~sh
node release/a9/static-switch.mjs bridge prior-edge.mjs output/site/publish "$WEB_ID" "$MINI_ID" bridge.mjs
node release/a9/static-switch.mjs promote prior-edge.mjs output/site/publish "$WEB_ID" "$MINI_ID" next-edge.mjs
node operations/release-health.mjs --business
~~~
