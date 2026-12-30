# A9 backend（独立新仓库）

本目录由 A9mini 的 `worker/` 迁移而来，可脱离 A9mini 独立运行测试与初始化数据库。

- **测试**：`cd backend && NODE_PATH=<A9>/.github/ci-tools/node_modules node --test --test-concurrency=1 tests/*.test.mjs`（或回退使用 `A9mini/.github/ci-tools/node_modules`；不在仓库提交 `node_modules`）。默认套件包含资金/安全/路由/会话/租约/订单/库存/审计/管理端/Cron/限流/备份恢复及 v17.5 适配测试；仅依赖旧测试网/bronze-lab/旧 a9-mini-app 前端/旧 v17.4 实验模块的用例归档在 `tests/legacy/`（见其 README）。
- **全新 D1 基线**由 `node db/build-baseline.mjs` 从冻结的 `migrations/0001..0049` 按需导出。结构含 212 个对象，支持重复执行，不含种子数据。v17.5 使用单独审核的正式迁移，参见 [数据库说明](db/README.md)。
- **v17.5 合约适配层**：`src/v175/`（零第三方依赖 ESM）：ABI 对照常量、消息编解码、getter 只读模型解析、`depositId`、运维重试参数校验、StateInit 地址派生；接入点清单见 `src/v175/README.md`，测试 `tests/v175-contract.test.mjs`。
- **部署配置占位**：`wrangler.toml` 生产段 Worker 名为 `a9-unconfigured`，D1 名称/ID 为 `REPLACE_NEW_A9_D1`/`REPLACE_NEW_A9_D1_ID`，合约地址为空占位；业务开关保持关闭且无真实凭据。`A9_PROTOCOL_VERSION` 默认已是 `v17.5`。上线前复制模板为私有 `backend/wrangler.production.toml` 并替换 Worker/D1/地址（预检会逐行比对模板与私有文件）。
- **旧路径说明**：`src/vendor/` 保存从旧 `a9-mini-app/js` 复制并被 `src/` 实际引用的 `v15-tx.js` / `v15-constants.js` / `ton-address.js`；`tests/helpers/ops/` 保存默认测试仍需要的旧 ops 本地 fixture 工具（已改写为新仓库路径）。

以下为旧仓库 README 原文，其中 `../a9-pulse`、`../ops`、`../docs` 等相对链接属于 A9mini 历史布局，仅作领域说明保留：

# A9 Worker、冲关卡与秘境商城出账

> **独立 A9 仓库说明**：本目录已从 A9mini 的 `worker/` 迁入并改为 `A9/backend/`。路径中的旧 `../../ops/`、`../../a9-mini-app/` 依赖已改为本地副本或移入 `tests/legacy/`（不参与默认测试）。新库基线见 `db/build-baseline.mjs` + `db/seed.sql`；v17.5 消息/getter/运维适配见 `src/v175/README.md`。`A9_PROTOCOL_VERSION` 默认 `v17.5`，业务开关默认全关；旧 A9mini 路径与地址不可用于本仓库。

Cloudflare Worker 与 D1 在本地集成线提供 v17.3 兼容轮次读取、`ton_proof` 钱包会话、秘境商城、冲关卡、市场和推广发卡接口。Telegram 提供可选入口与通知。生产入口为 [cf-worker.mjs](src/cf-worker.mjs)，[api.mjs](src/api.mjs) 与 [routes](src/routes/) 负责分发请求，[d1-presale-repo.mjs](src/d1-presale-repo.mjs) 负责商城账本。Pulse 公开包通过 [public-data.js](../a9-pulse/js/public-data.js) 读取公开配置和轮次。兼容版小程序通过 `a9-mini-app/js/data.js` 读取 JSON 接口的 `{ ok, data, ts }` 或 `{ ok: false, error }` 响应。

本页说明仓库实现。候选环境和生产环境的部署、D1 版本和业务开关均待现场核对。生产变更按[上线手册](../ops/MAINNET_LAUNCH_RUNBOOK.md)分波次授权。

v17.4 C 的读取、票据和历史适配用于离线联调。公开 Worker 的协议、部署与数据库状态按目标环境核对。详见[版本与环境基线](../docs/55-版本与环境基线.md)。

## 秘境商城与历史推广账本

- 商城由 `presale_hot_wallet` 负责自动发币与退款。四档秘境每单购买 1–10 个同档商品，配送费每单收一次 `0.06 GRAM`。付款确认后按[版本奖表](src/paid-chest-rewards.mjs)逐个抽取并封存。用户每次开启一个，保底与加赠合并发到购买钱包，按同一结果发卡到金库。新共振、跃迁和奇点按商品编号、行号和金额核验，历史订单沿用原奖表。详见[秘境 V10.0](../docs/blind-box-v3.md)。应付总额取下单时的[报价快照](src/presale-checkout-quote.mjs) `payTonNano`，不能把单价当实付，也不能用今天的配置推算旧单。
- 购买请求重试时沿用原订单编号与下单时的邀请归属。未填邀请码下单，之后再绑定，使用同一请求编号和相同参数重试仍返回原单。新归属从新订单开始生效。不得用新邀请码改写旧订单。
- [到账判定](src/presale-hotwallet.mjs)按收款端链上时间处理。付款钱包、订单、金额、报价及时间均可核验时，逾期付款或商城关闭后收到的符合条件款项可进入原路退款队列，按订单快照扣退回费用，默认 `0.03 GRAM`。按时付款但到期后才扫到、金额或付款人不匹配、缺少有效报价等情况转异常核对。小额转入不超过 `0.1 GRAM` 按尘额处理。退款排队与收款人实际到账分开核对。
- 每个钱包最多同时持有 3 笔仍有效的待支付订单；到期的未支付订单不再占用该数量名额和商城库存预留，相关发卡额度由后台到期处理释放。已支付订单不计入该待支付数量限制，也不设累计购买次数上限；其他库存、渠道额度与安全门禁仍适用。重复提交可使用同一幂等键取回原订单，不同订单内容不得复用同一键。
- `src/payout-daemon.mjs` 使用 `A9_PRESALE_HOT_WALLET_ADDRESS`、持久账本和 TonCenter 启动。执行模式另需明确配置商城签名钱包、A9 JettonMaster 及既有执行确认。旧推广热钱包配置无法启动推广扫描或出账。
- 无扫描游标时，TonCenter v3 从账本起点按逻辑时间升序补扫，不再只取最新 30 笔。`A9_PRESALE_SCAN_START_UTIME` 可指定已核实的最早账本时间（Unix 秒，默认 `0` 从创世开始）；不可填晚于仍可能付款的旧单时间。每批入账全部处理成功后才保存连续安全前缀，追平历史后才释放过期预留；RPC 异常、坏页和未终局交易均不得跳过。
- 商城常驻进程遇到入账查询抛错、列表格式错误或入账记账失败时，当轮暂停新增出款、退款发送和推广处理，保留扫描位置与预留。仍可用独立回执核对已发出的交易，补办已完成订单的买家发卡。缺少有效收款凭据时继续等待或转人工。异常心跳为 `degraded`，恢复后按下一轮实际结果更新。单笔隔离验收仍走单独入口。
- 同一进程从扫描到库存和心跳写完只运行一轮。跨实例共用编号时，旧心跳不能覆盖新记录，同秒优先保留异常状态。可用 `node --test worker/tests/payout-daemon-recovery.test.mjs` 在本地重现扫描中断、延迟回执、发卡恢复及重入场景。
- 发货进程的 `/readyz` 与 Worker 按相同的 `A9_RUNNER_HEARTBEAT_MAX_STALE_SEC` 算法判断过期，默认 120 秒，配置范围为 30 至 180 秒。两边应设相同值。同一编号同秒切到预演会撤销实发资格，下一条时间更晚且正常的实发心跳才可恢复。预演就绪只说明预演成功。突然停机无法写回时，接单端仍可能在过期前沿用旧状态。
- 发币和退款在签名前按入账、订单与尝试序号核对链上记录。新单首次完整扫描无记录即可发送，重试也必须预检。扫描失败或不完整继续等待。旧版随机编号无法还原全部历史尝试，无明确到账证据时转人工对账。恢复快照必须先切只读，尤其要人工核对快照之后的所有收支再恢复签名。
- 老客户端调用 `POST /api/promo/intent` 或 `POST /api/prediction/activate` 通过鉴权后收到 `410 PROMO_A9_RETIRED`。`GET /api/promo/balance/:wallet` 与 `GET /api/promo/claim/:id` 继续提供当前绑定钱包的历史账目。旧单响应标为 `payable: false`，没有付款地址。

## 推广冲关卡

推广卡直接发入金库。可交易卡可在市场卖出，所有用于冲关的卡只提供入场额度，用户自备 A9 本金及链上网络费。

| 付费秘境 | 标价 | 保底到最高 A9 | 直发 1 张 T5 的概率 | 邀请人所得（可交易） |
| --- | ---: | ---: | ---: | --- |
| 脉冲秘境 | 1.99 GRAM | 2,000–12,500 | 0% | 2×T1 |
| 共振秘境 | 9.99 GRAM | 11,000–60,000 | 0.1% | 2×T2 |
| 跃迁秘境 | 49.99 GRAM | 70,000–500,000 | 0.5% | 1×T3 |
| 奇点秘境 | 99.99 GRAM | 150,000–1,100,000 | 3% | 2×T3 |

| 免费助力箱 | 条件 | 奖励 |
| --- | --- | --- |
| 青铜 | 0 助力 | 2×T1，绑定 |
| 白银 | 2 助力 | 5×T1，绑定 |
| 黄金 | 10 助力、30 GRAM 商城流水 | 2×T2，可交易 |
| 白金 | 60 助力、300 GRAM 商城流水、50 人认证群 | 8×T2，可交易 |
| 钻石 | 300 助力、2,000 GRAM 商城流水、200 人认证群 | 2×T3，可交易 |

- 队长在群核验及队员条件满足后可获 `3×T2` 可交易卡。预热宝箱默认按 2 至 5 位有效好友发 `2×T1` 至 `5×T1` 绑定卡，以该轮配置为准。
- 通关返佣逐笔核对好友本人插卡锁仓的链上到账时间。到账前或同秒已绑定的才计入，晚绑定从下一笔有效锁仓开始，不追溯。扣除已提前退出的锁仓，按同一好友当轮的有效金额合计发可交易卡。购买秘境的邀请奖励和轮次空投独立计算。按 `100,000 A9 → 1×T3`、`10,000 A9 → 1×T2`、`1,000 A9 → 1×T1` 从高到低分档。单个邀请人单轮最多 300 张 T1 等值（T2 等于 10 张 T1，T3 等于 100 张 T1）。
- 轮次空投规则为普通奖 `1×T2`、大奖 `1×T3`，均可交易。历史预测奖励只供旧记录核对。
- 主网或生产环境的通关返佣和普通空投默认关闭，返回 `503 V17_CHAIN_SETTLEMENT_UNAVAILABLE`。只有符合[主网卡奖励复核与验收](../docs/51-主网卡奖励复核与验收.md)的部署才能预览、由两人复核、第三人执行。候选测试网沿用[终局核验逻辑](src/v17-finality-verifier.mjs)，两项请求只接收正整数 `roundId`。个人领取本金与奖励走合约，独立核对。
- 历史通关返佣和轮次空投中未能解析收卡钱包的记录保留为 `PENDING_BIND`，需按历史账本与身份映射审计核对，不能当作已经发卡。
- `quest_card_promo_quotas` 按渠道和卡档限制发行。额度用尽时拒绝发卡。秘境金库按每次开启的 A9 到账记录处理 `quest_card_chest_jobs` 发卡任务。整单变为 `COMPLETED` 后才处理符合条件的 `quest_card_promo_jobs` 邀请任务。返佣按渠道和订单号去重，任务可补跑，通知与卡片均以实际发放结果为准。

## 合成、锁仓与市场

| 合成 | 同档卡片 | A9 合成费 |
| --- | ---: | ---: |
| T1 → T2 | 10 | 5 A9 |
| T2 → T3 | 10 | 20 A9 |
| T3 → T4 | 10 | 200 A9 |
| T4 → T5 | 10 | 1,000 A9 |

服务端通过 `/api/config` 的 `questCards.fusionRecipes` 下发配方。合成费转入团队钱包，用户承担链上网络费。链上核验的备注为 `fuse:T[1-4]:<时间戳>`。旧付款单按建单时的配方快照核销，新建单使用 v3 配方。每轮 T4 的 80 张与 T5 的 8 张限额只用于旧单额外掉落，合成及宝箱固定赠卡均可分配稀缺卡编号。

新人免费 20 张 T1 可以合出最多 2 张绑定 T2。输入卡必须同档且同为可交易或同为绑定。绑定合出的 T2 无法出售、无法继续合成，锁仓需自备 `1,000 A9`，占单轮 3 个总槽之一。单轮 1 张免费白卡的限制只统计 `NEWBIE_FREE` 来源。市场常规手续费为成交金额的 `4%`，符合条件的折扣券可将其降至 `2%`。

应用和 Worker 按用户及钱包限制每轮仅可参与一次，每次选 1–3 张卡。未付款取消后可重新选择。成功参与后不可追加，提前解押后也不可重入。锁定的 v17 合约本身仍允许追加和重入。

轮次结算确定可领取金额。用户通过 [StakeTicket](../v17/contracts/StakeTicket.tolk) 发起领取，主控按[领取逻辑](../v17/contracts/RoundController.tolk)核算。未通关时头矿与普通部分分别按 95%、90% 退本，通关或异常中止可领回全部本金。结算不会自动逐个转账，到账以收款钱包记录为准。
付款核验超过单次扫描预算时返回 `409 ONCHAIN_SCAN_INCOMPLETE`，继续核验原单即可续扫，不能重新付款。分页位置与已命中的付款写入既有 `quest_card_events` 的 `PAYMENT_SCAN_PROGRESS`，Worker 重启及 RPC 暂时失败后继续使用。完整扫描仍未找到的部分会在下次核验重新检查，以等待索引补齐。关闸只限制新单：Cron 在合成、官方购卡或插卡开关为 `0` 时仍核验存量付款，履行已付款单；释放未付款卡片仍需严格的链上未付款证明。

### 市场部分到账管理处置

`POST /api/admin/market/listings/:listingId/resolve-partial` 需要管理员写权限及链上核验器，适用于仍锁定的 `PARTIAL_PAYMENT` 订单。关闭新单后仍可处理。请求需提供 `agreementRef`（协商或工单编号，最多 160 字符）和 `paymentTxHashes`（实际原付款的完整 64 位十六进制交易哈希）。

1. 补款成交：`decision: "COMPLETE"`，提交卖家款及团队费两笔哈希。核验原买家、两个收款人、金额及本单备注后，过户、哈希占用、处置回执与管理审计一次原子提交。
2. 协商退款准备：付款窗口及 60 秒宽限期结束后，`decision: "PREPARE_REFUND"`，登记全部已确认原付款。返回每笔的 `refundPlan`（原收款人、买家地址、确切金额、专用备注），并将订单置为 `REFUND_REVIEW`，阻止普通核验继续成交。若后来发现第二笔付款，必须一并纳入退款，历史已确认凭据不可省略。
3. 退款后释放：双方自行执行退款后，`decision: "REFUND"`，提交同一 `agreementRef`、全部原付款哈希及 `refunds: [{paymentTxHash, refundTxHash}]`。逐笔核验原收款人向买家退回确切金额、专用备注及实际落地交易；成功后撤单，释放卖家卡片和折扣券，同时原子记录 `admin_audit_logs`。本接口只核对证据，不代签、不转账、不声称平台可以单方追回卖家资金。

审计表缺失或写入失败会使整笔管理处置回滚。相同完成请求可幂等重试，不同证据不能改写已完成处置。失败或扫描未完时卡片继续锁定。锁单后的手续费收款地址按原单快照核对，历史订单缺少依据时待复核。

## D1 迁移、分布式租约与私人告警

- 已有库先核对迁移记录并按顺序补齐。[0025](migrations/0025_promo_to_quest_cards_v2.sql) 增加发卡额度与任务、通关返佣上限、告警状态及合成配方快照字段，并回填切换前已完成订单的待发返佣；[0026](migrations/0026_wallet_sessions.sql) 增加钱包证明挑战、钱包会话、6 位邀请码与旧身份映射审计（待换绑、未绑定及冲突记录需人工核查，已记账或状态不明的旧返佣保留历史记录供核查）；[0027](migrations/0027_admin_audit_logs.sql) 增加管理审计留痕；[0028](migrations/0028_payout_and_chest_job_leases.sql) 增加出账与发卡任务分布式租约、Webhook 幂等去重与写入幂等键；[0029](migrations/0029_query_indexes_and_cleanup.sql) 增加热查询组合索引并清理冗余单列索引；[0030](migrations/0030_market_orders_created_at_indexes.sql) 补齐用户市场订单按 `created_at DESC` 排序的组合索引。
- [0031](migrations/0031_quest_card_batch_supply_and_anchors.sql) 建立首批创世发行六个硬上限池、原子计数和管理员链上存证登记。`GET /api/cards/supply-transparency` 只返回聚合统计、SHA-256 和持仓 Merkle Root；管理员经 `POST /api/admin/cards/supply-anchors` 登记已广播的交易哈希，写入 `admin_audit_logs`。旧库缺少 0031 时公开查询返回 `migrationRequired`，所有直发失败关闭。
- `0032..0038` 校正首批发卡计数、补充市场与金库索引、透明账本缓存及预热奖励账本。`0039..0043` 覆盖嵌入会话、管理审计、定时任务租约、库存游标、支付意图与共享限流。
- [0044](migrations/0044_presale_checkout_quote.sql) 保存商城下单报价，[0045](migrations/0045_market_fee_wallet_snapshot.sql) 保存市场锁单时的手续费收款地址。迁移审计同时核对两列及对应触发器。
- [0046](migrations/0046_stake_review_queue.sql) 为已准备签名且待复核的插卡记录增加局部索引，和待处理队列分别查询后统一计数。用 `node ops/scripts/stake-queue-benchmark.mjs` 在仓库根目录复测读写开销。
- 当前[迁移目录](migrations/)为 **`0001..0046`，共 46 份**。各环境按实际绑定库的 `d1_migrations` 逐文件比对。远端版本待核实，迁移前先备份、验证恢复，并取得对应授权。
- 在仓库根运行 `node ops/scripts/d1-backup-drill.mjs`，对比空库与逐份迁移生成的对象，再模拟订单出账、旧快照恢复及对账，要求恢复后重复广播次数为 0。该演练仅使用本地 SQLite 与模拟链。实际备份恢复还需按[上线手册](../ops/MAINNET_LAUNCH_RUNBOOK.md)核对迁移记录、收支和待履约订单。
- 运维与弹性机制：`src/payout-daemon.mjs` 对已完成 A9 出账通过 `LEFT JOIN hot_wallet_payout_debits` 增量补漏并带分布式租约；`src/d1-http-client.mjs` 为每次请求设独立超时预算并仅对可重试瞬断做有限退避；`src/toncenter.mjs` 跨调用共享基于 `apiBase` 的节流窗口；市场列表与用户订单支持基于复合游标 (`nextCursor`) 与边界限制的稳定分页。
- 钱包灰度写操作使用 `A9_PILOT_MODE=allowlist` 和 `A9_PILOT_ALLOWLIST_WALLETS`，地址以逗号分隔。解析规则：按逗号切分、去首尾空白、忽略空项（支持尾随逗号），friendly / raw / testOnly 等同一地址的写法会归一到 `wc:hex64` 后比较。空名单合法但拒绝全部受保护写操作；出现无法解析的非空条目时，运行期对全部写操作失败关闭，部署时 `validateDeployEnv()` 直接返回 `PILOT_ALLOWLIST_INVALID` 并给出条目序号（不回显地址）。生产默认空名单，旧 Telegram ID 名单已退役、不再参与任何放行判断。
- 迁移 [0027](migrations/0027_admin_audit_logs.sql) 建立 `admin_audit_logs`：记录管理端写操作与鉴权失败（`action/path/method/actor_hint/client_ip/status_code/detail_json/created_at`）。`detail_json` 只按允许字段清单组装，token、Cookie、Authorization、钱包证明与原始请求体一律不落库。普通旁路审计失败不改变已成功业务的响应；市场资金管理处置要求审计与资金状态原子提交，审计失败则全部回滚。
- `POST /api/auth/logout` 只吊销当前会话，`POST /api/auth/logout-all` 吊销该钱包在当前网络下的全部有效会话。`POST /api/admin/sessions/revoke` 由有写权限的管理员吊销指定钱包会话。`GET /api/auth/session` 正常返回 `{ authenticated }`，供双端判断登录状态。
- 生产与候选配置均使用 D1 共享限流。实例内存计数只适用于本地或回退场景，不能据此推算全局额度。

### 定时任务与告警边界

[Wrangler 配置](wrangler.toml)中生产每分钟触发一次，候选的 `crons = []`。候选页面可用并不能证明后台任务运行。私人 Telegram 通知依赖 `A9_ADMIN_ALERT_TG_ID` 和 `A9_BOT_TOKEN`，未配置目标时静默。

| 场景 | 当前判断与核对方式 |
| --- | --- |
| 出账进程 | 资金阶段的就绪检查默认要求 120 秒内有有效心跳。私人提醒与就绪检查共用同一超时阈值。就绪检查还要求匹配网络、角色和执行状态，不能仅凭提醒判断可用性。 |
| 库存 | 主网私人预警默认为 2 GRAM 和 2,000,000 A9，取 `A9_HOT_WALLET_ALERT_GRAM_NANO` 与 `A9_PRESALE_ALERT_A9_RAW`。下单库存阈值另取 `A9_HOT_WALLET_MIN_GRAM_NANO` 与 `A9_PRESALE_MIN_A9_RAW`。 |
| 发卡 | 商城订单 `COMPLETED` 只说明订单已完成出账。买家发卡看 `quest_card_chest_jobs`，推荐人看 `quest_card_promo_jobs`。买家发卡的 `NEEDS_REVIEW` 和 `DEAD_LETTER` 进入私人复核提醒。任务读取失败时显示未知，所有类别均核实为空后才提示清零。 |
| 积压 | [队列统计](src/queue-observability.mjs)按阶段记录待办数量。清理、待发消息、发卡、预热和市场队列均以 501 表示至少 501 项。失败时记录 `FAILED` 和未知积压。验收时另核对最老任务和失败记录。 |
| 结算 | 活跃轮次达到 `stakeCloseAt + observationSeconds` 时按轮提醒。提醒不执行链上结算。 |

同类常规告警收到有效回执并记账后，30 分钟内不再提醒，恢复时另发通知。发送限时 8 秒，核对 Telegram 消息编号和接收人。发送失败就释放占位。进程中断或写回失败时，占位 30 秒后失效，下一次巡检按当时状态重试。回执丢失或未能入库仍可能导致重复通知。详见[告警实现](src/cf-worker.mjs)。

常驻发货进程的 `/livez` 表示进程可响应。`/readyz` 和 `/health` 只在本轮心跳写入生效后更新完成时间。心跳读写失败、时间倒退、跳轮或库存异常时返回 503，下一轮完整成功后恢复。若只有发货进程连不上 D1，Worker 仍可能在旧心跳有效期内接单，默认最长 120 秒。本机干跑就绪不能替代线上资金入口检查。

## 测试网私聊菜单

[测试 Bot 菜单](src/testnet-bot-menu.mjs) 只在共享候选的指定测试域名、测试网络、`@A9_TestnetBot` 私聊同时匹配时启用。新发的 /start 卡片直接上传 Pulse 欢迎图，主按钮用 Telegram 原生绿色，其他按钮跟随客户端主题。旧消息保留原网址。底部 A9 按钮由 BotFather 单独管理。

私聊入口只传允许的页面名，邀请归因仍由原 Webhook 处理。独立手机站自行校验钱包身份，/status 引导用户在独立站查看进度，不显示共享候选的轮次。勿以手机站地址替换 A9_PUBLIC_ORIGIN 或更改原有服务的认证域名。

使用仓库锁定的 Playwright 和 Chromium，在根目录运行 `node ops/scripts/render-bot-welcome.mjs` 从 Pulse 字体、标志和徽章再生成内嵌图片。追加一个 JPEG 输出路径可仅导出预览。用 `node --test worker/tests/testnet-bot-menu.test.mjs` 离线核对双语菜单、失败重试、路由和隔离条件。

## 并发请求、签名与 Telegram 恢复

[展示层](src/notification-view.mjs)按整数渲染目标价、预算和订单快照。开轮通知延迟重试时按锁仓起止时间与当轮规则重新判断阶段。已封盘或缺失时间时不推断当前适用的损失比例。群消息中的订单合计按历史快照展示，实际到账以钱包记录为准。

- 通用 `X-Idempotency-Key` 在业务执行前通过 `INSERT OR IGNORE` 原子占用，绑定钱包、操作范围和请求内容。相同键、不同内容返回 `409 IDEMPOTENCY_CONFLICT`；相同内容尚在处理中返回 `409 IN_PROGRESS`，客户端应保留同一键稍后重试。完成响应缓存 24 小时。业务抛错或非 2xx 会清除本次占位；若业务已经成功而缓存响应写入失败，则保留占位防止重做，需核实实际业务结果后处理，不能盲目删除占位并重发。
- 实盘签名在调用钱包前同步占用 `PendingTxManager` 的 `signing` 单槽。拒签、钱包错误或最终身份检查失败均按本次 ID 释放；成功直接转为 `confirming`。调用页面用回执 `pendingTxId` 接管同一条跟踪记录；其他交易或无匹配 ID 的 `start()` 无法覆盖。所有状态只存 `sessionStorage`，仍不把资金或凭证写入本地偏好存储。
- `POST /api/me/telegram` 需当前钱包 HttpOnly 会话及受允许的 Origin，请求体仅需 `{initData}`。服务端用本部署 Bot Token 校验 Telegram 签名、有效期及用户 ID，再建立通知关联。小程序与官网共享设置页提供「关联 Telegram 通知身份」按钮，需在 Telegram 内打开；过期凭据需重新打开小程序。关联后可保存通知偏好，并为战队群管理员校验提供已验证 ID。接口不信任裸 Telegram ID，不改变钱包主账户，也不会触发旧账户换绑、历史资金迁移或覆盖其他钱包的关联。
- Webhook 的 `telegram_webhook_updates` 只记录已成功处理的更新。处理中使用 `runner_leases` 的 120 秒租约；并发重投收到 503 `IN_PROGRESS`，处理异常或回复发送失败收到 5xx 并释放租约，允许 Telegram 重投。进程中断后租约到期可接管，已完成的更新仍返回 `duplicate:true`。
- 多目标群播报按 `eventKey + chatId` 保存成功回执；失败目标进入 `api_idempotency_keys` 的独立 `tg_delivery` 范围（不是用户请求范围），存投递内容、尝试次数、HTTP 状态和下次尝试时间。Cron 独立于当前轮次及行情 RPC 补跑，每次最多 10 个，仍严格受播报开关控制。一般失败至少等待 30 秒，429 尊重 `retry_after`（最多 600 秒），400/403 等待 30 分钟；成功目标不会随失败目标一起重发。
- 自动补发最多持续 24 小时。仍失败的目标变为 `status_code=410` 的持久死信，保留内容及失败记录，普通幂等过期清理不会删除它们；需运维核对收件群、权限及消息时效后另行处置。成功任务保留短期队列记录及长期目标回执。旧版只有总事件回执，无法从中可靠重建哪些群已收到，不自动重播这些旧事件。
- Telegram 已接收但网络回包丢失，或发送成功到回执落库之间进程中断时，外部投递可能重复。已记录成功的目标在普通重试中跳过。

## 存活与业务就绪探测

`GET /api/health` 的 `alive` 表示进程可响应，`ready` 表示业务可用。Worker 核验配置网络、`v17` 协议、D1、最近 60 秒链上状态，并明确返回 `checks.phase`、`checks.chain` 和 `checks.runner`。RPC 异常、错误协议或资金阶段缺失有效同网心跳时返回 HTTP 503、`ok:false`。只有链上明确返回 `currentRoundId=0` 且数据新鲜才属于合法 `NO_ROUND`，数据缺失不算未开轮。

资金入口全部关闭且没有待处理商城订单时为 `readonly`，Runner 可以为 `NOT_REQUIRED`；开启资金入口或仍有存量待处理订单时为 `funds`，要求生产心跳守卫开启且存在新鲜、同网、非 dry-run 的正常心跳。外部脚本同时核对 health/config，默认预期主网 v17；候选环境必须显式 `--network testnet`，可以用 `--phase readonly` 或 `--phase funds` 固定预期波次。例如：

```bash
node ops/scripts/external-uptime-check.mjs --base-url https://api.a9.lat --network mainnet --phase readonly
```

## 本地验证命令

在仓库根目录执行。

```bash
node --test --test-concurrency=1 worker/tests/*.test.mjs
node --check worker/src/server.mjs && node ops/scripts/d1-backup-drill.mjs
(cd worker && node src/server.mjs)
```

本地 Node 服务可用于调试读接口。持久账本、发卡原子性和迁移应以 Worker / D1 测试通过为准。

## 关键实现索引
- `src/wallet-sessions.mjs` / `src/auth.mjs`：iframe Bearer 短时会话（`transport: 'bearer'`，仅钱包 API）。
- `src/admin-session.mjs` 管理短时管理员会话、操作员映射与权限范围。`A9_ADMIN_TOKEN` 只作应急授权，不能签发会话。
- `src/delivery-lease.mjs` / `d1-presale-repo.mjs` / `presale-hotwallet.mjs`：lease_epoch fencing 与 payout 状态 CAS。
- `src/payout-daemon.mjs`：库存回执 keyset 游标（每轮 8 笔，重启续扫，链上查询失败 fail-closed）。
- `src/cron-coordinator.mjs`：全局/阶段租约、超时、执行记录；告警哨兵独立兜底。
- `src/rate-limit.mjs`：可信 IP 边界、分组额度、D1 共享限流适配器（`createD1RateLimitAdapter`）与 1 MiB 请求体上限；生产 `A9_SHARED_RATE_LIMIT_D1=1` 用 `DB` 绑定跨实例共享额度，关键入口后端不可用 fail-closed。
