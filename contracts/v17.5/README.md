# A9 Protocol v17.5（审计 F1–F5 + 逐笔入金确认恢复 E1）合约包

**状态（2026-12-18）：v17.5 合约候选在 F1–F5 修复基础上完成 E1 逐笔入金确认恢复；本地测试 91 项全绿、两次干净构建哈希一致、`verify.sh --long` 退出码 0。原 `4b3f26a` 复审结论仅限合约测试/审计层面；E1 改变 RoundController/StakeTicket 字节与 ABI，必须由未参与实现者重新独立复审并获业主书面确认后，才能进入 Cloudflare 清理、新后端建设、主网部署等操作。未合并 `release/a9-rc1`，未清理旧 A9 Cloudflare，未在主网部署、签名、铸币、注资或弃权。旧 v17.4 C / v17.3 / 4b3f26a 的产物、地址和部署包全部不可复用。**

- 分支：`codex/a9-v175-deposit-recovery`（基于 `codex/a9-v175-c` `4b3f26a`；v17.4 C `4450b61` 保留作对照）
- 工作树：`/Users/yu1/Desktop/A9-v175-recovery-work`
- 版本：`RoundController` / `StakeTicket` `17.5.0`；`JettonWallet` / `JettonMaster` `16.3.0`
- 构建：`cd v17.5 && acton build`（Acton 1.1.0）通过
- 测试：`cd v17.5 && acton test tests --fail-fast=false` → **91 passed in 14 files**；覆盖率 **行 96.3% / 分支 62.9%**
- 验收：`bash v17.5/verify.sh` 通过（退出码 0）；`bash v17.5/verify.sh --long` 长期场景通过（日志 `~/Desktop/A9-上线核对-20261218/v175-recovery-verify-long.log`）

## E1 逐笔入金确认恢复（相对 4b3f26a 的改动）

复审残留（V2 残余）：`TicketAddStakeAck` 是一次性 `NoBounce` 消息；若票据已入账而主控处理 ack 失败，`pendingDeposits` 永久 ≥1 且无恢复入口，轮次无法结算/中止。E1 用「每笔入金唯一 ID + 主控待确认记录 + 票据已入账回执记录 + 无许可重试探针 + 主控清理」解决，不按超时减计数、不设管理员清零、不重复入账或发币：

- **唯一入金编号 `depositId: uint64`**：`handleDeposit` 接受入金时分配 `(roundId << 32) | roundSeq`（`RoundMeta.nextDepositSeq: uint32` 每轮自增），与用户自填 `queryId` 完全解耦；同用户复用 queryId、并发/乱序/迟到消息都按 `depositId` 独立记账。
- **主控待确认记录**：`Storage.pendingDepositRecords: map<uint64, PendingDepositRecord{roundId, owner, amountRaw, isEarly}>`，接受入金时写入并与 `pendingDeposits` 计数 +1 同事务保存；确认或 bounce 按 `depositId` 精确删除。新增只读 `get_pending_deposit(depositId): PendingDepositRecord?`；`RoundView` 末尾追加 `pendingDeposits: uint32` 便于运维告警。
- **票据已入账记录**：`TicketStorage` 追加 `appliedDeposits: map<uint64, uint8>`（数据 1017 → **1018 bits**；空 map 无引用，非空时 1 引用，仍 ≤1023 bits / 4 refs；票据代码 BOC 由 1008 增至 1270 字节，长期租金相应上升）。`TicketAddStake` 携带 `depositId`，入账同事务写入该 map；同一 `depositId` 重复投递只重发 ack、不再记账。
- **ack 幂等**：`TicketAddStakeAck` 增加 `depositId`。主控按 `(owner, roundId)` 派生票据校验来源，按 `depositId` 查待确认记录并要求 round/owner 匹配；只删除一次并 `pendingDeposits -1`，重复/迟到/未知 ack 不再扣减（原实现重复 ack 可多减）。处理成功后主控向票据发送 `TicketDepositSettled{depositId}` 清理票据侧记录（值 `0.005 GRAM`；票据处理后把余额退回 owner，票据回到基础占用）。
- **可恢复探针**：新增无许可 `RetryDepositAck{queryId, depositId, roundId, owner}`（`0x5254000E`），须附带 ≥ `MIN_RETRY_DEPOSIT_ACK_VALUE = 0.05 GRAM`；校验 `depositId/roundId/owner` 与待确认记录一致（否则 `RecoveryNotFound(247)`）后向派生票据发送 `TicketDepositAckReq`（`0x52540308`，值 `VALUE_TICKET_MSG = 0.02 GRAM`）。票据只接受来自 `st.rc` 的探针，且仅当该 `depositId` 已入账时重发 `TicketAddStakeAck`，不改金额、不转账；未入账不回复。
- **bounce 按记录回滚**：`TicketAddStake` bounce 先按 `depositId` 找到待确认记录并核对 round/owner/amount/isEarly，才回滚轮次总额并写入 `failedPayouts`(reason=3)；未知或已确认的 `depositId` 迟到 bounce 被忽略，不会二次退款。
- **请求 bounce 加固**：票据 `onBouncedMessage` 仅在 `st.pending && qid == st.confirmSeq` 时回退序号并清 pending，其他 bounce 不再改票据状态。

新增 `tests/f6-deposit-recovery.test.tolk`（5 项）：正常入金记录/清理；用真实消息链截断在 `TicketAddStake` 后（ack 未送达）验证结算被 `DepositPending(250)` 阻塞、伪造 ack/错误绑定/低值重试被拒、重试恢复后金额与余额不变、重复重试被拒、原始迟到 ack 被忽略、结算与领取成功；重复 `TicketAddStake` 幂等与探针来源校验；已确认入金的迟到 bounce 不回滚不退款；同用户复用 queryId 两笔入金各自独立恢复。

## 相对 v17.4 C 的审计修复（F1–F5，保持）

### F1 入金票据失败退款
- `TicketAddStake` 携带 `owner` 与 `depositId`；控制器以 `BounceMode.RichBounce` 发送，失败 bounce 的原始 body 在 `RichBounceBody.originalBody` 中完整保留。
- `RoundController.onBouncedMessage` 校验 bounce 发送方等于按 `(owner, roundId)` 派生的票据地址，按记录精确回滚 `totalStakeRaw/earlyStakeRaw/stakeCount` 并把本金写入 `failedPayouts`（reason `PAYOUT_QUEUE_REASON_DEPOSIT_REFUND = 3`），发出 `EvUserPayoutQueued`。用户/任何人可用 `RetryUserPayout` 取回。
- `RoundMeta.pendingDeposits` 计数在入金被接受时 +1；`SettleRound`/`AbortRound`（含急停/空轮/超时）在 `pendingDeposits > 0` 时以 `DepositPending(250)` 拒绝，入金确认（ack）或 bounce 处理完成后才允许结算/中止。

### F2 第二跳 Jetton 转账失败可观测
- A9 Jetton 钱包 `onBouncedMessage` 恢复余额后向钱包 owner 发送 `A9TransferBounceNotice(0x6A9A0001)` / `A9BurnBounceNotice(0x6A9A0002)`（`{queryId, jettonAmount}`）；`NoBounce | CARRY_ALL_REMAINING_MESSAGE_VALUE | IGNORE_ERRORS`，不会形成 bounce 环。
- 控制器校验发送方必须是控制器自己的 Jetton 钱包；用户出账移入 `failedPayouts`，团队/销毁累加到 `pendingTeamReleaseRaw` / `pendingBurnRaw`，由 `RetryUserPayout` / `RetrySettlePayouts` 恢复。旧外层 bounce 处理保留。

### F3 成功回执不可由第三方伪造
- 控制器所有 `buildJettonTransfer` 的 `forwardPayload` 末尾带 `A9_RECEIPT_REQUEST_OP(0x6A9A0004)` 标记（保留 TEP-74 `Either` 的 `0` 标签）。收款方 A9 钱包检测到标记时发 `A9TransferReceipt(0x6A9A0003){queryId, jettonAmount, senderWallet}`；无 marker 的普通转账仍走标准 `ReturnExcessesBack`。
- 控制器仅在发送方为预期收款钱包、`senderWallet` 为控制器钱包、金额匹配、queryId 前缀为 `USER_PAYOUT_QID_PREFIX` 时清除 `inFlightPayouts`；`handleReturnExcesses` 为 no-op。

### F4 票据长期租金
- `TICKET_MIN_BALANCE = 0.1 GRAM`；控制器入金 `gasOk` 门槛 `0.12 GRAM`。票据接受空 body 纯 TON 充值且不改状态。
- 实测：0.1 GRAM 覆盖 2,435 轮期限（约 10 年）并可在 12 年直接领取，领取后票据实测余约 **0.00953 GRAM**（低于旧构建 0.01272）；约 21 年样本因票据代码增大（BOC 1008→1270 字节）使租金上升，在 compute 前冻结（TON 余额耗尽、账户 `TlbAccountStateFrozen`，A9 本金与票据记账未改写），需在此之前为票据及控制器/用户 A9 钱包充值；约 28 年冻结后普通转账不能解冻。0.1 GRAM 不是永久租金保证。

### F5 领取/退出确认可恢复
- `TicketClaimConfirm` / `TicketExitConfirm` 为 `RichBounce`；主控发送前写入 `ProtocolAux.pendingTicketConfirms`；票据处理后发 `TicketConfirmAck(0x52540409)`；主控按票据地址 + queryId 精确清除。
- `TicketStorage.confirmSeq: uint64` 每次用户请求递增，`TicketClaimReq/TicketEarlyExitReq/TicketClaimConfirm/TicketExitConfirm/TicketConfirmAck/RetryTicketConfirm` 的 `queryId` 均承载 confirmSeq；仅 `msg.queryId == st.confirmSeq` 时确认可改账，`pending` 期间同序号只应用一次，旧/未知序号忽略且不回 ack；被拒请求 bounce 回退序号。
- `RetryTicketConfirm{queryId, ticket}`：调用方附 ≥ `MIN_RETRY_TICKET_CONFIRM_VALUE = 0.12 GRAM`，`queryId` 必须等于 `get_pending_ticket_confirm(ticket).queryId`，主控转发 `RETRY_TICKET_CONFIRM_VALUE = 0.1 GRAM`。

### 额外修复
- F7 部分修复：无效入金即时退款走 `inFlightPayouts` + `sendUserPayout` 可追踪；`initiator == null` / 非 basechain 仍未跟踪；`<1 A9` dust 丢弃。
- F11：`TicketEarlyExit` 精确长度与无引用校验。
- F6、F8、F9、F10 未修（见残余）。

## 构建产物与哈希

Acton 1.1.0 在隔离副本中两次干净构建字节一致（`verify.sh` 校验 `artifacts.sha256`）。

| 合约 | 版本 | BOC 字节 | 编译代码哈希 | build JSON SHA-256 |
|---|---|---:|---|---|
| JettonMaster | 16.3.0 | 1,912 | `1295F7CA239E4AE321CCC460C59B76A47886EA6C4634498FACC3FCECA301DE64` | `e54a6976db341bc1780716b132e0745ad5ecaf609d0b1c47efefdb438fbe449d` |
| JettonWallet | 16.3.0 | 947 | `13B0A5E30D8C2CD3A21F1814F587614E95719E6478213D2A39C3CE95878ABDDA` | `2af448269a7b638fe0a78fe1b3de3ce1f13b4f3e636ab962d00161a7f7dc374f` |
| RoundController | 17.5.0 | 12,560 | `64DF8BD5D023739DB055679DF7FBD951D7D8C68FAA7C4D131DAAF0ABD24E129F` | `e91da0b13d027af34f991c85dd9d40201beea2bb111e9bd6ff0ccb0563b890a3` |
| StakeTicket | 17.5.0 | 1,270 | `512EE065D7533827A579224F6612902C9959379BB81C9420858DF94E1C7CB057` | `53b91fd885d9d0534af85bb0d5bb702c3b3a1d151e1a98d745bcc771facf0613` |

- ABI JSON 哈希亦在 [artifacts.sha256](artifacts.sha256)。JettonMaster/JettonWallet 与 4b3f26a 字节一致；RoundController/StakeTicket 因 E1 变化，**所有地址必须按新代码重新派生，不复用 v17.4 C / v17.3 / 4b3f26a 任何产物**。
- `verify.sh` 只读校验冻结 `v17`（`3163609`）与 `v17.4`（`4450b61`）未变化。

## 验证与交接

在仓库根目录（含基线提交）使用 Acton 1.1.0、Node 24 和 Python 3：

- `bash v17.5/verify.sh`：隔离副本构建两次并比对、`artifacts.sha256` 校验、ABI/消息布局检查、91 项测试与覆盖率、9 项 Node 研究测试、16,000 组领取算法对照、池子 CSV。
- `bash v17.5/verify.sh --long`：追加 maturity / order / user-costs / round-growth / tails 五个长期场景。
- 直接开发验证：`cd v17.5 && acton build && acton test tests --fail-fast=false`。

- [交接与审计输入](HANDOFF.md)　[接口与消息布局](INTEGRATION.md)　[经济模型说明](research/ECONOMY.md)
- [主控](contracts/RoundController.tolk)　[票据](contracts/StakeTicket.tolk)　[类型](contracts/types.tolk)　[Jetton 钱包](contracts/jetton/JettonWallet.tolk)　[复验脚本](verify.sh)

## 残余与未做事项

- **放行状态**：原 `4b3f26a` 复审结论仅限合约测试/审计层面；E1 改变了 RoundController/StakeTicket 字节与 ABI，需未参与实现者独立复审后由业主书面确认，方可进入 Cloudflare 清理、建新后端、主网部署等外部操作。
- F6（角色治理集中）、F8（`failedPayouts` / 待确认记录 / 新建 `pendingDepositRecords` 状态膨胀面）、F9（空轮状态语义）、F10（`get_reward_preview` 未限制本金）未修；F7 仅部分修复。
- 新增记录清理边界：`pendingDepositRecords` 仅在 ack 或 bounce 时删除（正常瞬时）；票据 `appliedDeposits` 在 ack 后由 `TicketDepositSettled` 删除。若控制器无法支付 0.005 GRAM 清理值，ack 处理整体回退、记录保持 pending，可 `RetryDepositAck` 重试恢复；若清理消息已发出而票据侧处理失败（票据冻结/OOG），控制器已删记录、无补发清理入口，票据侧残留 1 条有界字典条目（仅增加存储占用，不影响金额/结算/重放安全）。复审披露（D3–D5）：重试只覆盖“票据已入账、ack 丢失”；若票据未入账且其 RichBounce 也丢失，`pendingDepositRecords` 无清除路径需人工核对/升级；`RetryDepositAck` 净可用需 ≥0.05 GRAM（余量留在控制器，不退余；控制器欠费或票据冻结时需加缓冲/先充值租金）。
- 长期租金仍需运营关注：0.1 GRAM 约 12 年一次领取（领取后余约 0.00953 GRAM）；约 21 年需充值（票据代码 BOC 1008→1270 字节；1018-bit 数据仅多 1 bit，非主因）；约 28 年冻结不可靠补款解冻；控制器 0.11 GRAM 7 年冻结。不得承诺“永久可领/免费保管”。
- 新 Jetton 钱包会向普通 owner 发送第二跳失败通知；回执/通知 `IGNORE_ERRORS` 在极端余额不足时可能静默丢失，Worker 需对 `inFlightPayouts` 滞留告警。
- `RetryTicketConfirm` 固定转发 0.1 GRAM；票据欠费超过 0.1 或已冻结时需先充值租金再重试。
- 部署前置：控制器 `codes.jettonWalletCode` 必须与 JettonMaster 内嵌钱包代码一致、`ticketCode` 必须与 StakeTicket 构建一致；metadata URI 改变会改变主币地址，部署脚本必须硬校验。
- 未清理/新建 Cloudflare、未部署主网、未签名/铸币/注资/弃权。

现有应用和部署物料不得指向本目录；主网操作必须等独立审计报告与业主授权。
