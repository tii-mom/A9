# A9 性能改动的验收边界

以下条件同时适用于优化前后的有效请求。每项都有可执行的检查。测试通过只说明对应样本符合要求。

| 入口 | 必须保持的行为 | 自动检查 |
|---|---|---|
| 冲关选卡 | 3 个卡槽不得重复选同一卡，限一张新人卡，移除后其他新人卡恢复可选。总额和差额按整数计算 | [选卡测试](../packages/pulse/transactions/round-picker.test.mjs) |
| 合成 | 初始选满规定数量，仍可搜索全部卡号。展开、收起和改选后按库存顺序核对，核对不触发签名或提交 | [合成测试](../packages/pulse/transactions/fusion-picker.test.mjs) |
| 宝箱持有量 | 新旧钱包地址不可混算。已完成订单按订单号去重，历史金额解析和旧库回退不变。精简查询仅供展示，不用于发货、退款或付款判断 | [库存测试](../backend/tests/chest-holdings-read.test.mjs) |
| 宝箱助力 | 已付费、预热、已满、本人及关闭的宝箱均不可助力。免费箱按原顺序，另两组逆序。同秒保留原顺序规则 | [双存储测试](../backend/tests/chest-holdings-read.test.mjs)及[并发测试](../backend/tests/chest-mall.test.mjs) |
| 历史静态文件 | 先匹配批准的完整目录摘要，每条路径单独校验字节，仅共享完整摘要相同且校验通过的副本 | [留存资源测试](../operations/tests/retained-assets.test.mjs) |
| 并发构建 | 每批最多 8 项，不覆盖现有目录。在所有已启动写入结束后清理失败产物 | [发布测试](../packages/pulse/release.test.mjs) |
| 发布检查 | 核对网络、入口、总字节、文件表、路由与页面嵌入策略。注释不能充当生效配置 | [清单测试](../packages/pulse/release-manifest.test.mjs) |
| 仓库扫描 | 工作区、暂存区和完整历史都要查。缺失、读取失败或单对象超过 128 MiB 即报错退出，禁止默默跳过 | [发布安全测试](../operations/tests/release-safety.test.mjs) |
| 请求限速 | 共享计数器回复不合规时，按路由采用已定义的降级策略，敏感分组不得放行 | [限速测试](../backend/tests/rate-limit-boundaries.test.mjs) |
| 金库 | 钱包归属校验必须覆盖完整响应。只保留五档统计，不改变共享对象或服务端总数 | [金库测试](../packages/pulse/transactions/vault-inventory.test.mjs) |
| 历史订单 | 折叠时仍保留订单号和可访问链接，展开时只创建一份复制图标。独立弹窗无需父级监听 | [明细测试](../packages/pulse/transactions/order-details.test.mjs) |
| 卡包 | 数字 1 只表示已验证相同的钱包键，字符串 `"1"` 仍为独立的钱包键。原始金额与来源文字不得截断 | [卡包测试](../backend/tests/inventory-activity-reads.test.mjs) |
| 助力补发 | 不得改变同秒订单顺序、跨钱包隔离和验证失败行为。重复恢复不重复发放 | [补发测试](../backend/tests/chest-holdings-read.test.mjs) |
| 发布样式 | 只有全部选择器都依赖确认未用的演示类才移除。动态命名、组合选择器及不支持的语法保留 | [样式测试](../packages/pulse/release.test.mjs) |
| 终态订单 | 只丢弃对账中已计数且金额合法、没有收付哈希的过期或取消订单详情。保留任务关联、异常金额与迟到收款冻结额 | [账目测试](../operations/tests/ops-ledger.test.mjs) |
| 卡片核对 | 缺失挂单不能当作结清。同一卡再次挂单时，不把旧退款计划当作新单凭据。仅凭时间无法归属时标为待核验 | [挂单测试](../operations/tests/card-liability.test.mjs) |
| 退款记录 | 同笔付款重放不重计。历史释放不能覆盖其后的新付款。同秒无法判断先后时必须人工核验，始终禁止自动转账 | [时序测试](../operations/tests/card-liability.test.mjs) |
| 本地备份 | 默认兼容原快照。压缩格式必须核验两份摘要、解压长度和数据库，失败时不能覆盖现有文件或留下可用目标 | [还原测试](../operations/tests/backup-stream.test.mjs) |
| 长订单列表 | 重绘后，操作只指向当前已验证订单，不得冒用其他订单或过期按钮 | [订单绑定](../packages/pulse/transactions/order-details.test.mjs) |
| 持仓读取 | 精简后的订单仍须匹配用户和钱包，保留编号与大整数金额 | [持仓测试](../backend/tests/chest-holdings-read.test.mjs) |
| 批量开箱 | 每次只开一个，失败即停止，汇总不得丢失整数精度 | [批次测试](../backend/tests/chest-batch.test.mjs) |
| 旧宝箱 | 存量空编号按旧版字符串处理，公开记录仍然脱敏 | [空编号测试](../backend/tests/chest-batch.test.mjs) |
| 当日统计 | 按创建时间统计订单，按完成时间计算收入，跨日订单分别归属 | [跨日测试](../backend/tests/operator-overview.test.mjs) |
| 统计失败 | 无法读取时禁止将未定价的完成数报成零 | [异常测试](../backend/tests/operator-overview.test.mjs) |
| 盘点读取 | 正常历史按时间及编号逐条读取，无须一次性保留全部原始事件 | [逐条读取](../operations/tests/card-liability.test.mjs) |
| 异常时间 | 非整数时间保持待核验，参考金额和复核记录与旧版排序一致 | [异常排序](../operations/tests/card-liability.test.mjs) |
| 历史宝箱定价 | 旧订单按原报价核对，历史固定版沿用双倍卡面。四档秘境按商品编号和奖表版本核对。新共振、跃迁、奇点还需核对奖表行号，禁止仅按金额识别 | [定价测试](../backend/tests/catalog-consistency.test.mjs)及[秘境测试](../backend/tests/blind-box-v3.test.mjs) |
| 秘境金库 | 同档每单 1–10 个，只收一次发货费。存入不触发出账，每次只开启一个编号。「开启下一个」仅选同单未开项。保留旧版合开记录，重试不增发 | [金库测试](../backend/tests/box-vault.test.mjs)及[经营中心](../backend/tests/ops-dashboard.test.mjs) |
| 开启展示 | 动画按需加载，按已核对的奖表行播放。跳过、手动揭晓、回看、静音和减少动态效果均不影响发货。保存和分享使用标准回放，不提交开启请求 | [浏览器测试](../packages/pulse/box-film/player.test.mjs) |
| 卡片合成 | 五档面值、四条新配方与两档价格上限按整数计算。既有付费订单沿用原配方 | [配方测试](../backend/tests/catalog-consistency.test.mjs) |
| 补建判断 | 只有查询成功且确认本钱包没有待补订单时才复用持仓。旧库、失败、缺箱和归属冲突走原幂等路径 | [补建判断](../backend/tests/chest-holdings-read.test.mjs) |
| 海报二维码 | 只移除邀请海报不调用的输出方法，校验每个二维码单元与原库一致 | [二维码测试](../packages/pulse/release.test.mjs) |
| 账本快照 | 汇总笔数、详情与任务归属在同一只读快照内核验。保留无效金额、整数越界和外层事务 | [读取测试](../operations/tests/ops-ledger.test.mjs) |
| 任务归属 | 已取消订单仍可关联任务，找不到原始订单的任务必须报警 | [关联测试](../operations/tests/ops-ledger.test.mjs) |
| 宝箱快照 | 仅当同一引擎和同一数据库的两份结果都成功时一起使用。遇到缺箱，先尝试补建，丢弃两份旧结果再读。只读入口不补建 | [快照与异常测试](../backend/tests/chest-snapshot.test.mjs) |
| 钱包聚焦 | 支持预加载时只读取并解析脚本，点击才执行。两个地址须有同一版本号。省流模式跳过预取，首次预取失败时允许点击重试 | [双端钱包测试](../packages/pulse/surface-boundaries.test.mjs) |
| 交易页样式 | 只有整组选择器都要求未使用的演示类才可移除。否定条件里的类不算，未知语法保留 | [样式与二维码测试](../packages/pulse/release.test.mjs) |

## 如何复查

在仓库根目录运行 `node verify.mjs --long`。依赖安装和本地公开配置遵循仓库现有 CI。归档测试需用 `A9_ARCHIVED_INVENTORY` 指向原始只读快照。缺失快照时单独标明跳过数。

线上耗时、生产磁盘、真实用户评价和资金到账需要各自的证据。禁止把本地浏览器、模拟数据库、演练回执或合约测试填到这些栏目。
