# v17.5 结算证据操作说明

本模块默认关闭。Worker 和 Runner 都不需要结算私钥。多签人员独立审核后，在已有多签流程里签署。

## 启用前

* 本地使用 `backend/migrations/0050_v175_round_oracle.sql` 增量建表。冻结的基线仍止于 0049。独立发布库有自己的版本序列，当前尚未发布对应增量，不能直接套用旧库的迁移历史。
* 仅在完成相应环境的迁移与演练后才可启用 `A9_ROUND_ORACLE_ENABLED=1`。另将经审核的 JSON 配置填入 `A9_ROUND_ORACLE_CONFIG`。本次没有配置或部署。
* 配置必须包含 `network`、`controller`、`roundIds`（明确列举的整数数组）、`policy`（沿用 D-04 的完整策略）、`sources`（按主源、交叉核对源排序，2 至 4 个 `{id,url}`）。策略采用 24 小时锁仓、6 小时早期窗口、12 小时观察、8 个合格小时、7 天中止超时、14 天释放。示例阈值不可直接用于正式环境。
* 行情接口使用不同主机名的固定 HTTPS 地址。禁止凭据、查询串和重定向。上线前需核实上游价格数据独立、交易对为 A9/USD、计价规则一致。主机名不同不能证明上游数据独立。

## 行情接口与判定

每分钟 Cron 对配置范围内的当前轮采集，上一轮保留回执补查。复用已校验的链上快照。GET 参数包括 `network`、`controller`、`roundId`、`startSec`、`endSec`、`bucketSeconds=3600`。返回 JSON 需带同一网络、控制器、轮号、`sourceId`、`generatedAtSec` 以及 `hours` 数组。每项为 `{endSec,priceUsdE8}`。时间使用整数秒，价格用正整数字符串。小时边界从链上封盘时间逐个加 3600 秒，只回传已结束的完整小时。

D1 按网络、控制器、轮号隔离。相同报价重放不覆盖首次记录，修订价或冲突会阻止生成结算提案。观察结束后只有全部来源完整、偏差及达标判断一致、无待确认入金且本金非零，才可进入 READY。缺价可由后续巡检补查。DISPUTED 须人工复核，不能用 0 分结算。

## 离线复核与多签

1. 只读导出目标轮 `v175_round_settlement_evidence` 的单行 JSON 对象为 `row.json`，保留 `evidence_json` 字符串。取得独立审核的 `config.json`。在仓库根目录执行下列命令，按目标轮替换环境变量。

```sh
node operations/settle-round.mjs --config config.json --row row.json --round "$ROUND_ID"
```

2. 复核各来源原始数据摘要、每小时价格、达标数、目标价及哈希。提交前重新读取目标行，确认仍为 READY 且摘要未变。通过受信任的 v17.5 只读链上读取器导出独立的 `snapshot.json`。使用 `readProtocolAndPool()` 的 `network`、`controller`、`protocolVersion`、`codeVerified`、`codeHash`、`syncedAt`（毫秒）、`protocolState.currentRoundId`，以及 `controllerStorage` 中的 `keeper`、`roundOpener`、`timing` 和 `getRound(currentRoundId)` 的返回值 `round`。将这些字段放在 JSON 同一层。离线程序信任快照来源，不能自行验证文件来源，须在可信读取环境生成。
3. 快照仅接受 15 秒内的数据。使用第一步独立核对过的完整 `sha256:…` 摘要复算，生成待多签的单条未签名消息。

```sh
node operations/settle-round.mjs --config config.json --row row.json --round "$ROUND_ID" \
  --snapshot snapshot.json --approve "$REVIEWED_DIGEST"
```

4. 再次核对目的控制器、网络、0.35 GRAM 附款、轮号、`queryId`、分数和 `candleHash`。在审核过期前走外部多签。过期后重新核对。工具不广播，不自动签名，不自动中止。
5. Cron 在已结算状态下核对目标控制器交易、主链高度、成功执行结果、签署角色、消息及唯一结算事件。只有 VERIFIED 才在单轮详情展示 `settlementTxHash`。回执迟到时等待索引，禁止重复提交。超过上一轮的补查窗口须另行只读核对。
