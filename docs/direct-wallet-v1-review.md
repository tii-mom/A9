# A9 直购互斥候选复核

生产 NO-GO。基线 009779e056fe8002bae753fb1e9d2ee573789ae5。仅限隔离验证。未登记正式迁移，未改变部署配置、Runner、合约或资金参数。

## 边界和阻断项

- 旧 Web 与旧 Mini 在没有直购时仍受原有库存和待付款上限约束。保留普通入口可并行的行为。只要新旧两单中有一单来自直购，数据库就阻止同钱包未解决的冲突。旧草稿第 6 行的两个请求都走普通入口，期望一单，实际两单。保留失败，不能宣称所有入口都只允许一单。
- 同键只由插入成功者返回 START。审核需要首次响应携带的一次性随机凭据，数据库只留摘要。RECOVER 不返回凭据，不能重新授权。丢失 START 可能导致长期无法继续购买。已有认证查单和历史入口不受此凭据授权。原签前审核唯一键不变。旧版查询仍可能展示可付款状态，旧版审核写入受到触发器约束。没有运行两个完整版本的 Worker 混部。
- 预检仅作用于合成样本。无法解析、地址不一致、未规范化或新增的未知身份会关闭直购。测试辅助函数未获准用于正式数据。旧版写入非规范地址时，已有直购记录也可能导致该写入被拒绝。生产迁移需先停旧写入与审核、核对历史归属和同钱包冲突、核对数据库结构与触发器全文，再单独审批。当前运行时仅按名称和所属表检查触发器，不验证全文。
- 取消、过期、退款和未知付款没有自动解锁。旧退款逻辑不变。原有晚付退款测试通过，未验证新旧版本混部下全部晚付路径。独立资金复核仍拒绝放行。
- 入账链见 presale-hotwallet.mjs 的 finalized 判断。toncenter.mjs 的 isFinalizedWalletTransaction 和收款验证核对主链区块、收款交易、消息和金额。presale-hotwallet.mjs 的 _verifyReceipt 核对链、主合约、收款人、查询编号和完整扫描。d1-presale-repo.mjs 的 completeA9 将付款方扣账哈希与买家到账哈希分开保存。新 SQL 交叉检查入账、报价、出款、退款、赠卡任务、各档数量与实际卡片。SQL 不能独立重建链上证明，历史记录仍依赖写入者和原验证器。未验证真实终局。
- 原 Web 草案仍有待完成的恢复体验、钱包切换及浏览器验收。此前 Chromium 启动被拒绝，本轮没有重试。两个浏览器文件仅通过语法检查。iOS、Tonkeeper 和真实付款均未验证。禁止发布。

## 复验

仅用仓库已锁定的依赖。在仓库根目录使用 zsh。

```sh
export NODE_PATH=$PWD/.github/ci-tools/node_modules
node --test --test-concurrency=1 backend/tests/{direct-*,skydive-direct-guard-draft,checkout-flow-v175,presale-*,refund-*,bronze-launch-gate,a9-payout-recipient-receipt,payout-verification-fail-closed,v17-finality-verifier}.test.mjs
```

本机 output/evidence/guard07.log 共 233 项，232 通过，1 失败，0 跳过。含两项假表草图，不计作真实互斥证据。Worker 入口由 Node 调用，数据库分别使用 Miniflare 本地 D1 与 SQLite。模拟钱包、节点与交付。未使用生产数据。scope-before.log 记录两项误拦截。guard03.log 曾出现 CHECKOUT_STATE_STALE，改为批量导入测试结构与种子，未改时钟、门槛或等待。guard04.log 曾错误假定第一个请求总获胜，现按实际获胜者校验订单、凭据与重试键。

| 证据 | 最终结果 |
|---|---|
| direct-scope-v1.test.mjs | 旧 Web/Mini 并发、历史别名与不可解析行、两会话不同键、跨入口同键和不同键、旧写入者插入 NULL 全通过 |
| direct-worker-v1.test.mjs | 同键 START/RECOVER、缺失和错误凭据、重复审核、旧审核语句、取消后阻止新购、模拟实收后新购、异常出款与卡片、零行故障注入、部分迁移、六档卡表均通过 |
| skydive-direct-guard-draft.test.mjs | 8 通过，普通入口不同键竞态 1 失败 |
| checkout-flow-v175 与回执、退款、旧入口等 | 本次选定的其他用例均通过。不是全量 CI |

## 本地构建与回退

后端开关 A9_DIRECT_V1 默认关闭。Web 仅在构建显式传 --direct 时选择直购。默认 Web 和 Mini 与基线分别完整比对 54 个文件，均一致。旧工件在 output/baseline/tx-web 和 tx-mini。Web 直购树 SHA256 为 e038ccd6320efe88c55f0d6c0d714a9f2e79cc9293953e8960393934f010496f。关闭时 Web 为 54e6c9038f26dcc94f68bd18c9d56c0ea032c7f30d829248edd412e1c87e7d6d，Mini 为 8a4161e8557cb43146e9b0aaff819e4f820cedae0ff3744c1b54f07a9432f064。

如出现冲突、重复审核、回执异常或身份不明，保持直购关闭，使用旧 Web 并保留对原单的只读核验。关闭功能不会撤销数据库保护。勿撤除保护或重放未结交易。没有执行正式迁移和回滚。
