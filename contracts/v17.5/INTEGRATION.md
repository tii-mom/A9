# A9 Protocol v17.5 接入说明（审计 F1–F5 修复版）

**状态：v17.5 在 F1–F5 修复上补做 E1 逐笔入金确认恢复（depositId / RetryDepositAck / TicketDepositSettled）；本地测试 91 项全绿、`verify.sh --long` 退出码 0；E1 改变 RoundController/StakeTicket 字节与 ABI，需独立复审与业主确认后才能部署。尚未部署主网。旧 v17.4 C / v17.3 / 4b3f26a 的合约地址、代币钱包代码、产物和部署包全部不可复用。** 接入前必须按 v17.5 重新构建，核对代码哈希、ABI 与初始数据后重新派生 JettonMaster、A9 钱包、RoundController、控制器钱包和票据地址。

## 1. 版本与代码变化

| 合约 | 版本 | 要点 |
|---|---|---|
| `RoundController` | `17.5.0` | F1 RichBounce 入金退款、F2 钱包第二跳失败通知、F3 带 `senderWallet` 的成功回执校验、F4 入金门槛 0.12 GRAM、F5 `pendingTicketConfirms`/`RetryTicketConfirm`/`TicketConfirmAck`；`RoundMeta.pendingDeposits` + `TicketAddStakeAck` 入金处理中锁与 `DepositPending(250)`；**E1**：`depositId` 逐笔记录 `Storage.pendingDepositRecords`、`RetryDepositAck`、`TicketDepositAckReq`、`TicketDepositSettled`、`get_pending_deposit`、`RoundView.pendingDeposits`；另将无效入金退款纳入 `inFlightPayouts` 追踪 |
| `StakeTicket` | `17.5.0` | `TicketAddStake.owner`/`depositId` 校验；空 body 租金充值；入账后写入 `appliedDeposits` 并发送 `TicketAddStakeAck`（含 `depositId`）；E1 新增 `TicketDepositAckReq`（仅 `st.rc`，已入账才重发 ack）与 `TicketDepositSettled`（清理）；确认后发送 `TicketConfirmAck`；`TicketStorage` 追加 `confirmSeq` 与 `appliedDeposits` map（1018 bits，空 map 无引用）；`TicketEarlyExit` 长度校验（F11）。票据派生数据变化 → 票据地址与 v17.4/v17.4 复审版均不同 |
| `JettonWallet` | `16.3.0` | 无 marker 时保持标准 TEP-74 行为（`ReturnExcessesBack`）；检测到控制器回执 marker 时返回 `A9TransferReceipt{queryId, jettonAmount, senderWallet}`；第二跳转账/销毁 bounce 恢复余额并向 owner 发送 `A9TransferBounceNotice`/`A9BurnBounceNotice` |
| `JettonMaster` | `16.3.0` | 内嵌上述新 JettonWallet 代码；代币主合约地址、所有 A9 钱包地址和钱包代码哈希均与 v17.4/v17.3 不同 |

经济规则（7B/1.2B 两池、2,435 个有效轮、5x 封顶、通关 20% 即时 + 80% 14 天线性解锁、未通关 95%/90%、提前解押 85%/烧 15%、中止全退、角色治理）未变。

## 2. 消息操作码与布局

地址按标准 267 bits（1 位存在 + 8 位 workchain + 256 位 hash）计；`coins` 为 VarUInteger 16（4 位长度 + 数值位）。所有多字节整数按大端。

| 消息 | 操作码 | 字段（按顺序） | 总位数 |
|---|---|---|---:|
| `TicketAddStake` | `0x52540301` | `queryId:64, depositId:64, roundId:32, amountRaw:64, isEarly:1, owner:address(267)` | 524 |
| `TicketAddStakeAck` | `0x52540302` | `op32, queryId:64, depositId:64, roundId:32, owner:address(267)` | 459 |
| `TicketDepositAckReq` | `0x52540308` | `op32, queryId:64, depositId:64, roundId:32, owner:address(267)`（控制器→票据探针） | 459 |
| `TicketDepositSettled` | `0x52540309` | `op32, depositId:64`（控制器→票据清理） | 96 |
| `RetryDepositAck` | `0x5254000E` | `op32, queryId:64, depositId:64, roundId:32, owner:address(267)`（无许可重试） | 459 |
| `TicketClaim` | `0x52540403` | `queryId:64`（用户自填，内部确认改用车票序号） | 96 |
| `TicketClaimReq` | `0x52540405` | `queryId:64`（**confirmSeq**）, `owner:267, roundId:32, earlyAmountRaw:128, lateAmountRaw:128, principalDone:1, rewardClaimedRaw:128` | 780 |
| `TicketClaimConfirm` | `0x52540402` | `queryId:64`（**confirmSeq**）, `rewardClaimedRaw:128` | 224 |
| `TicketExitConfirm` | `0x52540408` | `queryId:64`（**confirmSeq**）, `exitedEarlyRaw:128, exitedLateRaw:128` | 352 |
| `TicketConfirmAck` | `0x52540409` | `queryId:64`（**confirmSeq**） | 96 |
| `RetryTicketConfirm` | `0x5254000D` | `queryId:64`（必须等于当前 pending 的 confirmSeq）, `ticket:address(267)` | 363 |
| `RetryUserPayout` | `0x5254000C` | `queryId:64, payoutId:32` | 128 |
| `A9TransferBounceNotice` | `0x6A9A0001` | `queryId:64, jettonAmount:coins` | 96+coins |
| `A9BurnBounceNotice` | `0x6A9A0002` | `queryId:64, jettonAmount:coins` | 96+coins |
| `A9TransferReceipt` | `0x6A9A0003` | `queryId:64, jettonAmount:coins, senderWallet:address(267)` | 363+coins |

- **逐笔入金确认（E1）**：入金被接受时主控分配 `depositId = (roundId << 32) | roundSeq`（`RoundMeta.nextDepositSeq` 自增，与用户 `queryId` 无关），写入 `Storage.pendingDepositRecords[depositId] = {roundId, owner, amountRaw, isEarly}` 并 `pendingDeposits +1`。票据入账成功后 `TicketAddStakeAck{queryId, depositId, roundId, owner}` 回主控；主控以派生票据校验来源、按 `depositId` 匹配记录与 round/owner 后删除记录、`pendingDeposits -1`，并发送 `TicketDepositSettled{depositId}`（值 0.005 GRAM）让票据删除 `appliedDeposits[depositId]` 并退余量。重复/迟到/未知 ack 不再扣减。ack 丢失时任何人可发 `RetryDepositAck{queryId, depositId, roundId, owner}`（净可用 ≥0.05 GRAM，扣转发 0.02 与费用后余量留在主控、不退回；若主控有存储欠费需另加缓冲；校验记录绑定否则 `RecoveryNotFound(247)`），主控向票据转发 `TicketDepositAckReq`（值 0.02 GRAM）；票据仅接受 `st.rc` 且 `appliedDeposits[depositId]` 存在且 round/owner 匹配时重发 ack，不改金额、不转账。入金 bounce 按 `depositId` 查记录并核对 round/owner/amount/isEarly 后才回滚/退款；已确认或未知 `depositId` 的迟到 bounce 被忽略。
- **内部请求确认序号（v17.5 审计修复）**：`TicketStorage` 追加票据本地自增 `confirmSeq: uint64`。用户发送 `TicketClaim`/`TicketEarlyExit` 时由票据在 `beginRequest` 递增序号；票据发往主控的 `TicketClaimReq.queryId`、`TicketEarlyExitReq.queryId` 及主控发出的 `TicketClaimConfirm.queryId`、`TicketExitConfirm.queryId`、`TicketConfirmAck.queryId` 都携带该序号，**不再等于用户原始 `TicketClaim/TicketEarlyExit.queryId`**（用户 queryId 可复用，不能作为确认/ack 幂等键）。`get_pending_ticket_confirm(ticket).queryId` 返回该 confirmSeq；`RetryTicketConfirm.queryId` 必须与当前 pending 的 confirmSeq 相同，否则返回 `NoPendingTicketConfirm(249)`。票据只接受 `msg.queryId == st.confirmSeq` 的确认：`pending==true` 应用一次；`pending==false` 且序号相同视为已确认后的幂等重试（只回 `TicketConfirmAck` 与余量）；其他旧/未知序号确认被忽略且不产生 ack。主控拒绝请求并 bounce 时票据回退该序号，失败/空领取不改变票据状态。Worker/索引器必须以 getter 返回的 confirmSeq 作为重试/回执匹配依据。
- **回执 marker**：`A9_RECEIPT_REQUEST_OP = 0x6A9A0004`。控制器 `buildJettonTransfer` 在 TEP-74 inline `forwardPayload` 中写入 `0` 标签位 + 32 位 marker（共 33 bits）。收款 A9 钱包同时兼容带 `0` 标签的形式与裸 32 位 marker；没有 marker 的转账仍按标准 TEP-74 返回 `ReturnExcessesBack`，不改变普通用户/交易所空载荷行为。
- **严格长度**：`TicketClaim`、`TicketEarlyExit` 只接受操作码 + 64 位 queryId 且无引用，多余位/引用报 `BadInput(211)`。`TicketAddStake` 报 `TicketAddStake` 字段须完整。
- **RichBounce**：控制器发送 `TicketAddStake`、`TicketClaimConfirm`、`TicketExitConfirm`（含重试）使用 `BounceMode.RichBounce`。bounce body 为 `RichBounceBody(0xFFFFFFFE)`，原始消息在 `originalBody` 引用中（解析时不能按 `0xFFFFFFFF` 截断体读取）。控制器自身钱包的 `AskToTransfer`/`AskToBurn` 仍用 `Only256BitsOfBody`，bounce 为 `0xFFFFFFFF` + 前 256 bits；控制器两种格式都支持。
- **退款/失败通知**：控制器第一跳失败仍有外层 bounce 处理；第二跳失败由控制器自己的 A9 钱包恢复余额后向控制器发送 `A9TransferBounceNotice`/`A9BurnBounceNotice`，通知使用退回消息剩余 TON、`NoBounce|IGNORE_ERRORS` 发送，不会形成二次 bounce。

## 3. 控制器状态、错误与重试参数

- `Storage` 末尾追加 `pendingDepositRecords: map<uint64, PendingDepositRecord>`（顶层字段，`pendingDepositRecords` 与 `scheduledSettled` 同位；`RoundMeta` 追加 `nextDepositSeq: uint32`；`RoundView` 末尾追加 `pendingDeposits: uint32`）。
- `ProtocolAux` 末尾追加 `pendingTicketConfirms: map<address, TicketConfirmPending>`；`TicketConfirmPending { kind: uint8（1=claim confirm，2=exit confirm）, queryId: uint64, firstRaw: uint128（claim 为 rewardClaimedRaw；exit 为 exitedEarlyRaw）, secondRaw: uint128（claim 为 0；exit 为 exitedLateRaw） }`。
- 只读 `get_pending_ticket_confirm(ticket: address): TicketConfirmPending?` 与 `get_pending_deposit(depositId: uint64): PendingDepositRecord?`，Worker/运营据此发现未收到 ack 的确认/入金并重试；`get_round(...).pendingDeposits` 可直接告警。
- `DepositPending(250)` 表示仍有入金待确认/退回：等待 ack/bounce 或 `RetryDepositAck` 恢复后重试 `SettleRound`/`AbortRound`；禁止以跳过校验方式结算。
- `handleTicketConfirmAck` 只接受来自对应票据地址、queryId 匹配的 ack；不匹配或未知票据直接忽略。
- `RetryTicketConfirm` 无许可；调用方须附带足够 TON：可用净额至少 `MIN_RETRY_TICKET_CONFIRM_VALUE = 0.12 GRAM`（`0.1 GRAM` 会导致 action phase 失败；仅 0.1 输入现在以 `NotEnoughValue(234)` 拒绝）。`queryId` 必须等于 `get_pending_ticket_confirm(ticket).queryId`，否则以 `NoPendingTicketConfirm(249)` 拒绝。控制器向票据转发精确 `RETRY_TICKET_CONFIRM_VALUE = 0.1 GRAM` 的确认；剩余留在控制器余额。
- `NoPendingTicketConfirm = 249`；`DepositPending = 250`；`PAYOUT_QUEUE_REASON_DEPOSIT_REFUND = 3`；`PAYOUT_QUEUE_REASON_BOUNCE = 1`；`PAYOUT_QUEUE_REASON_LOW_GAS_DEPOSIT = 2`。
- **入金门槛与处理中锁**：`handleDeposit` 要求 `inboundTon >= 0.1 GRAM && availableForOutbound(inboundTon) >= 0.12 GRAM`（旧 0.08 门槛失效）。应用锁仓仍应保证总附款 0.30 GRAM、转发值约 0.15 GRAM，以覆盖 0.12 门槛与票据 0.1 GRAM 留存。每次接受入金会在 `RoundMeta.pendingDeposits` +1 并发送 RichBounce `TicketAddStake`；票据入账成功后发 `TicketAddStakeAck(0x52540302)` 回主控 -1，票据入金 bounce 也 -1。`pendingDeposits > 0` 时 `SettleRound`、`AbortRound`（超时/急停/空轮撤销）均以 `DepositPending(250)` 拒绝，入金确认/退回处理完后才允许开轮层操作。低于门槛的有效 A9 入金按 `refundInvalidDeposit` 处理：净可用足够时走 `inFlightPayouts` + `sendUserPayout` 并发出 `EvDepositRefunded`，由 `A9TransferReceipt` 清在途；不满足时进入 `failedPayouts`（`LOW_GAS_DEPOSIT=2`）或极低值丢弃。
- **票据租金**：`TICKET_MIN_BALANCE = 0.1 GRAM`（旧 0.02）；票据每次交互后尽量保留 0.1 GRAM。任意地址可向票据发送**空 body** 纯 TON 转账充值租金，不改变票据数据。审计实测：12 年无充值仍可直接一次领取（领取后票据实测余约 0.00953 GRAM，不是永久 0.1）；约 21 年样本因票据代码增大（BOC 1008→1270 字节）导致租金上升而在 compute 前冻结：TON 余额被耗尽、账户 `TlbAccountStateFrozen`，A9 本金与票据记账不被改写；必须在此之前由运营/用户为票据及控制器/用户 A9 钱包充值；约 28 年冻结后普通转账不能解冻。12 年领取后票据实测余约 **0.00953 GRAM**（非 0.1，也低于旧构建的 0.01272）。`TicketStorage` 追加 `confirmSeq`（见上）提供请求级重放保护：不同/旧序号确认、pending 期间旧确认、旧 ack 清除新 pending 均已被阻断。
- **控制器 TON 储备**：控制器/钱包长期不活动会被存储费耗尽并冻结（测试中仅部署 0.11 GRAM 的控制器 7 年后冻结，补 TON 不会自动解冻）；生产必须保持控制器、控制器 A9 钱包、JettonMaster、长期票据的 TON 租金储备并监控余额。
- **事件与索引**：`EvDepositAccepted` 在发送 `TicketAddStake` 前发出；若票据入金真实 bounce，控制器补发 `EvUserPayoutQueued{reason=3}` 与 `EvDepositBounced` 并精确回滚轮次（活动轮与已中止轮均回滚统计；有 `pendingDeposits` 锁时结算/中止不会与未处理入金交错）。索引器不得仅凭 `EvDepositAccepted` 认定最终入账，需按 `EvDepositBounced` 冲正。`EvClaimed` 只表示控制器已记账并排队出账；到账以收款钱包发出的 `A9TransferReceipt`（`senderWallet=控制器钱包`）为准，失败以控制器钱包的 `A9TransferBounceNotice` 为准。标准 `ReturnExcessesIgnore` 不再清除 `inFlightPayouts`（控制器兼容处理为 no-op）。回执/通知使用 `IGNORE_ERRORS`，极端余额不足时可能静默丢失，Worker 应对 `inFlightPayouts` 滞留告警。

## 4. 领取与金额规则（保持）

`get_ticket_data` 仍为 10 项：`rc, owner, roundId, amountRaw, earlyAmountRaw, lateAmountRaw, principalDone, rewardClaimedRaw, exited, pending`。`TicketStorage` 实际数据位数为 **1018 bits**（`confirmSeq: uint64` + `appliedDeposits` map 存在位；空 map 无引用，有未清理入金回执时 1 引用；仍 ≤1023 bits / 4 refs），`TicketView` 不变。票据代码 BOC 因新增逻辑由 1008 字节增至 1270 字节，长期存储租金相应上升。按目标主控代码与票据代码重新派生地址；不要按返回数组长度猜版本。

`get_reward_preview` 返回 `totalRewardRaw, immediateRaw, lockedRaw, unlockedLockedRaw`；累计可领 = 已确认 `rewardClaimedRaw` 与当前累计（即时 20% + 已解锁 80%）的差额，再加应退本金。通关先按个人总奖向下取整，再取即时 20%，锁定部分按秒线性解锁向下取整；未通关按两段本金 95%/90% 分别向下取整；中止全退。已试算/已领取金额见 [README.md](README.md) 与测试样本。

提前解押：用户在锁仓期内向票据发送 `TicketEarlyExit{queryId}`（至少 0.34 GRAM）；票据置 `pending` 并转发 `TicketEarlyExitReq`；控制器退 85%、烧 15%，写 `pendingTicketConfirms[ticket]`，以 RichBounce 发送 `TicketExitConfirm` 并发送 A9 转账/销毁；票据处理后发 `TicketConfirmAck` 并清 pending；控制器收到 ack 清待确认记录。确认丢失/失败时按 `get_pending_ticket_confirm` + `RetryTicketConfirm` 恢复。

普通领取：票据检查 `pending`、存储欠费、冻结状态等，预留控制器最低转发值 0.16 GRAM + 欠费 + 0.01，转发 `TicketClaimReq`；控制器写 `pendingTicketConfirms`、`inFlightPayouts`，发 `TicketClaimConfirm`（RichBounce，0.02 GRAM）与用户出账；票据确认后 `TicketConfirmAck(0.01)` 并退余量。重试确认只重发确认，不重复出账。

## 5. 接入/适配清单

- 新代币地址/钱包地址全部按 v17.5 重新计算；旧 v17.4 C 与 v17.3 地址禁止上线使用。控制器 `codes.jettonWalletCode` 必须与 JettonMaster 内嵌钱包代码一致，`ticketCode` 必须与构建 `StakeTicket` 一致；metadata URI 进入主币初始数据并改变主币地址。
- Worker 轮询 `get_pending_ticket_confirm`、失败队列 `get_failed_payout`、协议状态 `pendingTeamReleaseRaw`/`pendingBurnRaw`；分别提供 `RetryTicketConfirm`（附 ≥0.12 TON，queryId 取 getter 返回值）、`RetryUserPayout`（附 ≥0.18 TON）、`RetrySettlePayouts`（附 ≥0.35 TON）运维入口。结算/中止遇到 `DepositPending(250)` 应等待入金 ack/bounce 后重试。
- 索引器支持 `TicketAddStakeAck`（含 `depositId`）/`A9TransferReceipt`/`A9TransferBounceNotice`/`A9BurnBounceNotice`/`TicketConfirmAck`/`EvDepositBounced`/`EvUserPayoutRecovered`，按 `senderWallet`、confirmSeq/queryId、金额匹配；旧 `ReturnExcessesIgnore` 不再作为成功依据。团队释放/销毁失败只进入 `pendingTeamReleaseRaw`/`pendingBurnRaw`，需轮询 `get_protocol_state`。
- 前端/运营对长期未领取票据和/或控制器/钱包提供 TON 租金提醒与空 body 充值；不给用户承诺“永久免费保管/永久可领”，并披露 10–12 年、21 年与 28 年边界。
- 经济与角色治理接口 `get_protocol_state`、`get_round`、`get_pool_schedule`、`get_reward_pool_budget`、`get_governance_config` 字段与 v17.4 一致；`get_pending_ticket_confirm` 为新增只读。内部消息 `TicketClaimReq/TicketClaimConfirm/TicketExitConfirm/TicketConfirmAck` 的 queryId 语义已改为票据 confirmSeq（见第 2 节）。

[消息布局测试](tests/claim-format.test.tolk) · [F1–F5 专项测试](tests/) · [E1 入金恢复测试](tests/f6-deposit-recovery.test.tolk) · [ABI 检查](research/check-abi.mjs)
