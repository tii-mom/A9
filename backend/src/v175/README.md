# `src/v175/` — A9 Protocol v17.5 合约适配层

零第三方依赖 ESM（复用 `../ton-cell.mjs`、`../ton-address.mjs`），把 `contracts/v17.5/` 的消息/只读模型/运维规则集中成独立模块。**新仓库的 `A9_PROTOCOL_VERSION` 默认已是 `v17.5`**，共享版本解析（`src/v15-indexer.mjs`）、运行 readiness（`src/readiness.mjs`）、生产门禁（`src/cf-worker.mjs`）与 Mac 出账守护进程（`src/payout-daemon.mjs`）均已接受 v17.5；但现有链上读取器/索引器尚未切换到 v17.5 的 getter 解码（见下方接入清单第 3 项），必须在真实部署前完成。完整合约说明见 `A9/contracts/v17.5/INTEGRATION.md`、`README.md`、`HANDOFF.md`。

## 模块

| 文件 | 内容 |
|---|---|
| `constants.mjs` | 版本（RoundController/StakeTicket `17.5.0`、JettonMaster/JettonWallet `16.3.0`）、全部消息/事件操作码、错误码（含 `RecoveryNotFound=247`、`NoPendingTicketConfirm=249`、`DepositPending=250`）、轮次状态、出账队列原因、金额门槛（0.05/0.12/0.18/0.35 GRAM 等）、`A9_RECEIPT_REQUEST_OP = 0x6A9A0004`。 |
| `codec.mjs` | 29 个 v17.5 消息的 TL-B 编解码：`encodeMessage` / `encodeMessageBoc` 等价物（`serializeBoc(encodeMessage(...))`）/ `decodeMessage` / `messageBitLength` / `MESSAGE_SPECS`。严格校验 opcode、字段顺序/类型、无尾随位、无引用。覆盖 `RetryDepositAck(0x5254000E)`、`TicketDepositAckReq(0x52540308)`、`TicketDepositSettled(0x52540309)`、`TicketAddStake(0x52540301)`、`TicketAddStakeAck(0x52540302)`、`TicketClaimConfirm/ExitConfirm/ConfirmAck`、`RetryTicketConfirm(0x5254000D)`、`RetryUserPayout(0x5254000C)`、`RetrySettlePayouts`、`SettleRound/AbortRound/EmergencyAbortRound/CancelEmptyRound/OpenRound`、`TicketClaimReq/TicketEarlyExitReq`、`A9TransferReceipt/A9TransferBounceNotice/A9BurnBounceNotice` 等。 |
| `read-model.mjs` | getter 栈解析（TonCenter v2 `['num','0x..']` / `['slice',{bytes}]` / `['cell',{bytes}]` / `['null']` 与原生值均可）：`decodeGetterResult(method, stack)` 及 `decodeGetRoundStack`（末尾 `pendingDeposits`）、`decodeGetPendingDepositStack`、`decodeGetPendingTicketConfirmStack`、`decodeGetFailedPayoutStack`、`decodeGetProtocolStateStack`、`decodeGetGovernanceConfigStack`、`decodeGetPoolScheduleStack`、`decodeGetRewardPoolBudgetStack`、`decodeGetRewardPreviewStack`、`decodeGetPendingRoleUpdateStack`、`decodeGetTicketDataStack`、`decodeGetWalletDataStack`；`GETTER_LAYOUTS` 与 ABI 字段逐项对应。可空多槽结构按 Tolk 规则占 N+1 槽（末槽 typeid=0 表示 null）。 |
| `deposit.mjs` | `depositId(roundId, seq) = (BigInt(roundId) << 32n) | BigInt(seq)` 与 `splitDepositId`。 |
| `ops.mjs` | 运维动作参数校验与编码：`buildRetryDepositAck`（≥0.05 GRAM、需 `get_pending_deposit` 记录，否则 247；校验 depositId 高位 roundId 与 owner）、`buildRetryTicketConfirm`（≥0.12 GRAM、`queryId` 必须等于 `get_pending_ticket_confirm(ticket).queryId`，否则 249；0.1 GRAM 会 234）、`buildRetryUserPayout`（≥0.18 GRAM）、`buildRetrySettlePayouts`（≥0.35 GRAM）、`evaluateSettleGate`（`pendingDeposits>0` → `DepositPending(250)` 等待 ack/bounce/`RetryDepositAck` 后再重试）、`classifyContractError`/`isDepositPendingError`（247/249/250/234/240 等策略）。 |
| `address.mjs` | StateInit 地址派生：`deriveTicketAddress({ rc, owner, roundId, ticketCode })`（TicketStorage 初始 1018 bits，空 `appliedDeposits` 无引用）与 `deriveJettonWalletAddress({ owner, jettonMaster, jettonWalletCode })`（WalletStorage 初始 538 bits）。`ticketCode` / `jettonWalletCode` 接受 `Cell`、base64 BoC 或 `build/*.json` 产物对象。 |
| `index.mjs` | 统一出口。 |

测试：`tests/v175-contract.test.mjs`（22 项）。逐项读取 `contracts/v17.5/build/abi/*.json` 核对版本、操作码、结构字段名/类型、getter 列表与返回字段、错误码/事件码；核对 `contracts/v17.5/artifacts.sha256` 与 `build/*.json.code_boc64` 根哈希；锁定每条消息精确位长与 Cell/BoC round-trip；锁定 getter 解析、重试门槛/错误语义、depositId 与地址派生。

## Worker / 索引器接入点清单（对照 `contracts/v17.5/INTEGRATION.md` 第 5 节）

> 本次迁移只提供适配层与测试；以下现有文件尚未切换默认逻辑，接入时按项修改并补集成测试：

1. **协议版本开关与配置**：`wrangler.toml` 各环境 `A9_PROTOCOL_VERSION` 目前仍为 `"v17"`；启用 v17.5 时显式改为 `"v17.5"`（示例见 `wrangler.toml` 注释）。`src/cf-worker.mjs` 的 `resolveProtocolVersion` / `validateCandidateEnv` / 路由白名单（`/api/v17/...`）、`src/payout-daemon.mjs` 的版本解析（当前仅接受 `v17`/`v17.4`/`v17.4-c`，需接受 `v17.5`）、`src/isolated-fast.mjs` 均需感知新版本。
2. **新地址与代码哈希**：禁止复用旧 v17.4 C / v17.3 的 JettonMaster、A9 JettonWallet、RoundController、票据地址与部署包；按 `contracts/v17.5/build/*.json` 重新派生（`src/v175/address.mjs`）。控制器 `codes.jettonWalletCode` 必须与 JettonMaster 内嵌钱包代码一致、`ticketCode` 与 `StakeTicket` 构建一致；metadata URI 会改变主币地址。`src/acton-broadcaster.mjs` 默认协议根已指向 `contracts/v17.5`，旧 `ops/tolk/*.tolk` 发送脚本需按新协议工程重做。
3. **轮询与只读状态**：Worker/Cron/管理端轮询 `get_pending_ticket_confirm(ticket)`、`get_pending_deposit(depositId)`、`get_failed_payout(payoutId)`、`get_protocol_state`（`pendingTeamReleaseRaw`/`pendingBurnRaw`）、`get_round(...).pendingDeposits`、`get_governance_config`。现有 `src/v174-chain-reader.mjs` / `src/v17-finality-verifier.mjs` 对 `get_round` / `get_ticket_data` 解码需按 v17.5 新 `RoundView`（17 字段，末尾 `pendingDeposits`）、`get_ticket_data`（10 字段不变）、新事件与内部消息调整。
4. **运维重试入口**：提供 `RetryTicketConfirm`（附 ≥0.12 TON，`queryId` 取 `get_pending_ticket_confirm(ticket).queryId`）、`RetryDepositAck`（附 ≥0.05 TON）、`RetryUserPayout`（附 ≥0.18 TON）、`RetrySettlePayouts`（附 ≥0.35 TON）。使用 `src/v175/ops.mjs` 做门槛校验与消息构建；`SettleRound`/`AbortRound` 遇 `DepositPending(250)` 应等待入金 ack/bounce 或 `RetryDepositAck` 后重试，禁止以跳过校验方式结算。
5. **交易所/出账语义**：`TicketAddStake`/`TicketAddStakeAck` 携带 64 位 `depositId`（`(roundId<<32)|seq`）；`TicketClaimReq`/`TicketClaimConfirm`/`TicketExitConfirm`/`TicketConfirmAck` 的 `queryId` 为票据本地 `confirmSeq`（**不是**用户原始 queryId）；`TicketConfirmAck` 只接受匹配 `confirmSeq` 的 ack。`TicketStorage` 追加 `confirmSeq` 与 `appliedDeposits`（1018 bits）；`RoundMeta` 追加 `pendingDeposits`/`nextDepositSeq`；`ProtocolAux` 追加 `pendingTicketConfirms`；`Storage` 追加 `pendingDepositRecords`。
6. **索引器事件与回执匹配**：支持 `TicketAddStakeAck`、`A9TransferReceipt`（以收款钱包发出的回执为准，匹配 `senderWallet=控制器钱包`、`queryId`、`jettonAmount`）、`A9TransferBounceNotice`、`A9BurnBounceNotice`、`TicketConfirmAck`、`EvDepositBounced`、`EvUserPayoutRecovered`；`EvDepositAccepted` 在消息发出前触发，入金票据真实 bounce 时按 `EvDepositBounced` 冲正（含活动轮与已中止轮统计、`pendingDeposits` 锁）。`EvClaimed` 只表示已入账并排队出账；标准 `ReturnExcessesIgnore` 不再清除 `inFlightPayouts`；回执/通知使用 `IGNORE_ERRORS` 可能静默丢失，需对 `inFlightPayouts` 滞留告警。
7. **租金与用户提示**：`TICKET_MIN_BALANCE = 0.1 GRAM`、`RC_MIN_BALANCE = 0.1 GRAM`；票据/控制器/钱包长期不活动可能被存储费冻结（约 12 年票据租金、21 年补充、28 年冻结边界），运营需监控余额并提示空 body 纯 TON 充值（`TopUpTons` / 空 body）。前端/运营不得承诺“永久免费保管/永久可领”。
8. **现有文件对应关系**：`src/cf-worker.mjs`（协议门禁/Cron/路由）、`src/api.mjs` 与 `src/routes/admin-routes.mjs`（管理端重试与只读接口）、`src/payout-daemon.mjs` 与 `src/presale-runner.mjs`（出账/恢复）、`src/d1-growth-store.mjs`/`src/d1-presale-repo.mjs`（结果落库与告警）、`src/v17-finality-verifier.mjs`/`src/v174-chain-reader.mjs`（链上事件/getter）、`src/tg-broadcaster.mjs`/`src/notification-view.mjs`（告警文案）。

## 备注

- `INTEGRATION.md` 第 2 节表格的三条新消息总位数已按复审 D2 修正为 **459 bits**（`opcode:32 + queryId:64 + depositId:64 + roundId:32 + owner:267`）；本适配层与测试以 ABI/合约 struct 为准锁定该值。
- 地址派生尚未在主网/测试网实际部署验证；`tests/v175-contract.test.mjs` 用「手工 StateInit 拼接」独立复算并与 `deriveTicketAddress`/`deriveJettonWalletAddress` 对照，且校验 `build/*.json` 根哈希与 `artifacts.sha256` 一致。链上启用前仍需按 v17.5 新产物重新派生并做真机核对。
- 合约测试位于 `contracts/v17.5/tests/*.tolk`；适配层不复制合约测试，只做 JS 侧消息/getter/规则/派生一致性锁定。
