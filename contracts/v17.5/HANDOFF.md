# A9 v17.5（审计 F1–F5 修复）阶段交接单

**阶段：阶段 1 测试闭环完成，待阶段 2 独立审计。尚未备份/清理旧 A9 Cloudflare，未创建新生产后端，未部署主网、未签名、未铸币、未注资、未弃权。不得使用 v17.4 C / v17.3 的旧产物、旧地址或旧部署包上线。**

- 日期：2026-12-18
- 分支：`codex/a9-v175-c`（基于 `76548f8`，首轮测试闭环提交 `c906dde`，审计修复提交见分支 HEAD；v17.4 C `4450b61` 保留作对照，未修改）
- 工作树：`/private/var/folders/91/g64zvkyd7wqd7hfzqnqy9ykr0000gn/T/opencode/a9-v175-c`
- 版本：`RoundController` / `StakeTicket` `17.5.0`；`JettonWallet` / `JettonMaster` `16.3.0`
- 构建：`cd v17.5 && acton build` 通过（Acton 1.1.0）
- 测试：`cd v17.5 && acton test tests --fail-fast=false` → **86 passed in 13 files**；覆盖率 **行 96.1% / 分支 62.8%**
- 验收脚本：`bash v17.5/verify.sh` 通过；`bash v17.5/verify.sh --long` 五个长期场景通过（见第四节）
- 独立审计：首轮报告 `/Users/yu1/Desktop/A9-上线核对-20261218/A9-v17.5-C-主网合约独立审计报告.md` 结论**不放行**（V1 F5 重放保护不足、V2 F1 非活动轮晚到 bounce、V3 F4 长期租金、V4 queryId 复用等）。已修复 V1/V4（票据本地 `confirmSeq` 请求序号绑定 + 确认/ack/重试严格匹配）与 V2（`RoundMeta.pendingDeposits` 入金处理中锁 + 中止轮回滚），补充 5 项回归测试。复审报告 `/Users/yu1/Desktop/A9-上线核对-20261218/A9-v17.5-C-主网合约独立审计复审报告.md` 最终结论**放行（仅限合约测试/审计层面）**：合约代码阻断项已关闭，复审条件（修正 `summarize-costs.py` 旧留存断言与文档措辞并复跑 `verify.sh --long` 取得 `LONG_EXIT=0`）已全部关闭；`6219fdc` 仅改脚本/文档，未改合约字节。F4 长期租金列为部署运营前置条件，不得承诺永久免费保管；进入阶段 3 仍需业主最终确认。

## 一、阶段 1 实际做了什么

### 1. 基线复测与失败证据
接手时工作树只有上一窗口遗留的未跟踪 `v17.5/tests/scratch.test.tolk`（无其他未提交修改，无运行中的 acton 写入进程）。该文件已移到仓库外留档：
`/private/var/folders/91/g64zvkyd7wqd7hfzqnqy9ykr0000gn/T/opencode/a9-v175-c-scratch-archive/scratch.test.tolk`。
接手基线（不含 scratch）：`acton build` 通过；`acton test tests --fail-fast=false` 为 **46 passed / 14 failed（60 项，9 文件）**（交接单原写 44/16，实际复测为 46/14；失败集合仍是 claim-settlement 8、schedule 5（4 个状态哈希 + 1 个 12 年迟到票据）、protocol 存储欠费 1）。基线完整输出保留在：
`/private/var/folders/91/g64zvkyd7wqd7hfzqnqy9ykr0000gn/T/opencode/a9-v175-baseline-test.log`。

### 2. 更新 14 个旧失败测试
- `claim-settlement` 8 项：`checkClaim` 由期待 `ReturnExcessesIgnore` 改为期待收款钱包 → 控制器的 `A9TransferReceipt{queryId, jettonAmount, senderWallet=控制器钱包}`，并断言 `inFlightPayouts`、`failedPayouts`、`pendingTicketConfirms` 清空；待确认重复领取测试同样断言 `pendingTicketConfirms` 清空。未削弱金额/供应量/票据断言。
- `schedule` 4 个 `expectFundingReturned`：不再比较整份 storage 哈希，改为逐项验证池子/轮次/配置/索引/团队与销毁挂账/余额/票据状态不变，同时要求退款走追踪出账 `EvDepositRefunded` + `A9TransferReceipt`（`senderWallet=控制器钱包`）清空 in-flight，且 `nextPayoutId` 只前进 1；另验证 `rewardFundedRaw/teamFundedRaw/treasury` 不变。这是更强而不是更弱的断言。
- `schedule` 12 年迟到票据：改为验证 0.1 GRAM 留存下 12 年后无需额外充值即可一次领完 600 A9（本金 100 + 累计奖金 500）；另新增 21 年耗尽租金失败安全测试（`TicketClaim` 退出码 234，票据未 pending、未扣本金、无 EvClaimed、无失败出账）。
- `protocol` 存储欠费用例：按新语义重写为“票据保留 0.1 GRAM 仍能受理，7 年后最小 0.11 GRAM 控制器在存储费后冻结 → `TicketClaimReq` 计算跳过，票据 bounce 后未 pending/未扣本金/未记奖金，无 EvClaimed，控制器冻结且无幽灵出账”。

### 3. 测试暴露并修复的实现问题（不是只改断言）
1. **RichBounce 解析错误（F1/F5 真实 bounce 根本不工作）**：原 `RoundController.onBouncedMessage` 对 `BounceMode.RichBounce` 仍执行 `skipBouncedPrefix()` 后按 `0xFFFFFFFF` 截断体读取 32 位 op，但 RichBounce 的 `in.bouncedBody` 是 `RichBounceBody{originalBody, originalInfo, ...}`（前缀 `0xFFFFFFFE`）。真实 bounce 测试显示票据已失败但轮次未回滚、`failedPayouts` 为空。已在 `onBouncedMessage` 识别 `0xFFFFFFFE` 并解析 `originalBody` 引用；Only256BitsOfBody 路径保留。
2. **Jetton 钱包第二跳 bounce 解析下溢（F2 真实第二跳失败）**：原 WIP 将 `BounceOpToHandle.fromSlice(...)` 改为非 lazy 完整解析被 `Only256BitsOfBody` 截断的 `InternalTransferStep`/`BurnNotificationForMinter`（地址字段被截断），真实第二跳 bounce 计算以 `Cell underflow(9)` 失败，无法恢复余额或通知 owner。已改为只按 `op + queryId + coins` 读取恢复所需字段，再恢复余额并向 owner 发 `A9TransferBounceNotice`/`A9BurnBounceNotice`。
3. **RetryTicketConfirm 0.1 TON 输入 action phase 失败**：原检查仅要求可用额 ≥0.1 GRAM，实际还要付计算/转发费，调用方只附 0.1 TON 会失败。新增 `MIN_RETRY_TICKET_CONFIRM_VALUE = 0.12 GRAM` 入站检查（不足干净返回 234），向票据仍精确转发 `RETRY_TICKET_CONFIRM_VALUE = 0.1 GRAM`。
4. **确认重放/幂等（F5 双领/重放，初版；已被首轮审计否定并由第 5 节 `confirmSeq` 取代）**：阶段 1 曾追加 `lastConfirmQid: uint64`（953 → **1017 bits** ≤1023），但该条件在首轮独立审计中被证明不完整（见第 5 节 V1/V4）。当前实现以 `confirmSeq` 请求级绑定为准；`lastConfirmQid` 仅存在于历史提交 `c906dde`。

### 5. 首轮独立审计后的修复（V1/V2/V4 阻断项）
首轮独立审计（对象 `c906dde`）结论不放行，主要阻断：
- **V1（高）F5 重放保护不足**：`TicketClaimConfirm/TicketExitConfirm` 条件 `st.pending || msg.queryId != st.lastConfirmQid` 会在新请求 pending 时接受旧确认、在 pending=false 时接受不同旧 qid 确认，可能回退 `rewardClaimedRaw` 或再次扣新入金；控制器 ack 只比用户 queryId，存在复用冲突。
- **V2（中）F1 非活动轮晚到 bounce 不回滚**：`onBouncedMessage` 只在 ACTIVE 回滚，已中止/已结算轮总额保留失败入金，统计/会计不一致。
- **V4（中）确认身份使用用户自选 queryId**：可复用（含默认 0），旧 ack 可能清掉新 pending。
- **V3（中，长期运营）F4 冻结/租金边界**、**V5（低）静默失败/普通 owner 通知兼容**、**V6（部署前置）配置代码一致性**、**V7–V10 残余**（F6/F7/F8/F9/F10，F11 已关闭）、**V11 文档注释不一致**、**V12 测试缺口**、**V13 审计时长期日志未含 tails 完整结果**。

本次修复：
1. **F5/V1/V4 修复**：`TicketStorage` 将 `lastConfirmQid` 改为 `confirmSeq: uint64`（自增请求序号，数据仍 1017 bits ≤1023）。`beginRequest` 每次用户请求递增序号并写入 `TicketClaimReq/TicketEarlyExitReq.queryId`；控制器把该序号存入 `pendingTicketConfirms[ticket].queryId` 并在 `TicketClaimConfirm/TicketExitConfirm.queryId`、`TicketConfirmAck.queryId` 中回传。票据确认仅当 `msg.queryId == st.confirmSeq` 时处理：`pending==true` 应用一次并清 pending；`pending==false` 且同序号视为已确认后的幂等重试，只回 ack/余量不改账；其他旧/未知序号确认忽略且不 ack。请求被主控拒绝 bounce 时回退 `confirmSeq`，空领取/失败请求不改变票据状态。`RetryTicketConfirm.queryId` 必须等于当前 pending 的 confirmSeq，否则 `NoPendingTicketConfirm(249)`。旧请求 ack 无法清掉新 pending；用户复用同一 queryId 也不冲突。新增测试：旧 claim 确认回退防护、旧 exit 确认不扣新入金、pending 期间旧确认不清 pending、旧 ack 不清新 pending、同用户 queryId 复用、人工注入 ack 丢失状态后的重试幂等。
2. **F1/V2 修复**：`RoundMeta` 追加 `pendingDeposits: uint32`。`handleDeposit` 接受入金时 +1；`TicketAddStake` 成功后票据发新消息 `TicketAddStakeAck(0x52540302) {queryId, roundId, owner}` 给主控 -1；入金 bounce 也 -1。`SettleRound` 与 `AbortRound`（超时/急停/空轮撤销）在 `pendingDeposits > 0` 时以 `DepositPending(250)` 拒绝，确保入金票据处理完成前不会结算/中止造成总额与票据不一致；入金 bounce 后活动轮与已中止轮均回滚 `totalStakeRaw/earlyStakeRaw/stakeCount`。新增测试：pending 入金阻塞急停、pending 入金阻塞结算并在 bounce 后恢复结算/领取/退款。
3. 文档同步：`README.md` / `INTEGRATION.md` / `HANDOFF.md` 更新 `TicketAddStakeAck`、`confirmSeq` 语义、`DepositPending`、新哈希、F4 审计实测边界（12 年领取后约余 0.01272 GRAM、21 年需充值、28 年冻结不可靠补款解冻）、V5–V13 残余与部署前置条件。
4. 新测试计数：86 项（新增 F5 3 项 + F1 2 项 + 原 81 项）。`verify.sh` 期望更新为 86 passed，`check-abi.mjs` 更新 `RoundMeta.pendingDeposits`、`TicketAddStakeAck`、`TicketStorage.confirmSeq`。

### 6. 新增专项测试（首轮 21 项 + 审计修复 5 项；更新旧测试后共 86 项）
- `tests/f1-deposit-bounce.test.tolk`（2）：真实 RichBounce（篡改票据 owner 触发 `TicketAddStake` 以 `NotOwner(237)` 失败）→ `EvDepositBounced` + `EvUserPayoutQueued(payoutId=1, reason=3)` + 精确回滚轮次 + 失败出账 100 A9 → 无许可 `RetryUserPayout` 成功、`A9TransferReceipt` 清在途、`EvUserPayoutRecovered`；伪造非票据发送方 RichBounce 被忽略。
- `tests/f2-wallet-bounce-notice.test.tolk`（3）：真实第二跳用户出账失败（篡改收款钱包 minter 使 `InternalTransferStep` 以 `NotValidWallet(74)` 失败）→ 钱包回调 `A9TransferBounceNotice(queryId=USER_PAYOUT_QID_PREFIX|payoutId, amount)` → 控制器 `failedPayouts` + `EvUserPayoutQueued(reason=1)` + 钱包余额恢复 → 恢复钱包后 `RetryUserPayout` 成功；第二跳团队释放失败 → `pendingTeamReleaseRaw` + `RetrySettlePayouts` 成功；第二跳销毁失败（篡改 master 供应量触发 `BalanceError(47)`）→ `pendingBurnRaw` + `RetrySettlePayouts` 只烧一次、总供应量精确。
- `tests/f3-receipt-forgery.test.tolk`（2）：第三方真实 marker 转账（同 queryId、同金额、`sendExcessesTo=控制器`）→ 收款钱包真实发出 `A9TransferReceipt{senderWallet=攻击者钱包}`，控制器拒绝、`inFlightPayouts` 保留、无 failedPayout；伪造直接回执也被拒；随后真实出账回执（`senderWallet=控制器钱包`）清空在途。另一项验证无 marker 普通转账仍返回标准 `ReturnExcessesBack`，带标签/裸 marker 返回 `A9TransferReceipt` 且 `senderWallet` 正确。
- `tests/f4-ticket-rent.test.tolk`（7）：空 body 充值（owner 与第三方运营方均可，余额增加且票据数据哈希不变）；票据 stake 后与确认后保留 0.1 GRAM；0.12 GRAM 入金门槛接受、0.11 GRAM 走追踪退款并清在途；12 年直接领取；21 年未充值失败安全（本金 100 A9 完整、未 pending）；21 年经运营充值票据 + 控制器钱包 + 用户钱包租金后 600 A9 全额领取；28 年耗尽冻结后领取计算跳过、无 A9 损失。
- `tests/f5-confirm-retry.test.tolk`（首轮 4 项 + 审计修复 3 项）：真实 `TicketClaimConfirm` bounce（篡改票据 rc 触发 `NotTicket(236)`）→ 裁决出账成功、`pendingTicketConfirms` 保留且 getter 可读（kind=1, queryId=1, firstRaw=100 A9, secondRaw=0）→ 恢复票据后 `RetryTicketConfirm`（附 0.12 TON，queryId=1）成功、outbound 确认精确 0.1 TON、`TicketConfirmAck` 清空、票据确认、不重复付款、再次重试返回 249；真实 `TicketExitConfirm` bounce 类似（kind=2, queryId=1, 退 85 A9、烧 15 A9、不重复退/烧）；通过 `helpers.setPendingConfirm` 人工注入“票据已确认但主控仍保留 pending 记录”的 ack 丢失状态后重试幂等（票据状态哈希/余额/供应量/`nextPayoutId` 不变，无第二次出账，0.1 TON 输入以 234 干净拒绝）；退出确认重放不扣同一锁仓期新入金；新增不同/旧序号 claim 确认不回退奖励、旧序号 exit 确认不扣新入金、pending 期间旧确认不清 pending 且旧 ack 不清新 pending（同用户 queryId 复用）。注意：ack 丢失为人工状态注入模拟，未在真实链上丢包环境验证。
- `tests/jetton.test.tolk` 增 1 项：master 内嵌钱包代码哈希等于 `build("JettonWallet").hash()`、钱包派生地址一致、钱包数据自报字段一致。
- `tests/claim-format.test.tolk` 增 1 项：`TicketEarlyExit` 多余位/引用拒绝（F11）；票据数据位数断言更新为 1017 bits。
- 原有 `normal payout clears inFlightPayouts and rejects spoofed ReturnExcesses` 与 `real JettonTransfer bounce queues failedPayouts and recovers via RetryUserPayout` 继续通过；`jetton.test.tolk` 标准 TEP-74 铸币/转账/销毁 3 项继续通过。

## 二、当前状态与验收输出

- `cd v17.5 && acton build`：通过。
- `cd v17.5 && acton test tests --fail-fast=false --color never`：**86 passed in 13 files**。
- 覆盖率：`All files` 行 96.1%（1178/1226），分支 62.8%（1014/1614）。分合约行覆盖：RoundController 97.4%、StakeTicket 99.3%、JettonWallet 98.3%、JettonMaster 74.5%、storage 100%、types 100%。
- `bash v17.5/verify.sh`：退出码 0；隔离副本两次构建一致；`artifacts.sha256` 8 项（4 个 build JSON + 4 个 ABI JSON）校验通过；v17.5 ABI/消息布局检查通过；9 项 Node 测试通过；16,000 组领取算法对照通过；池子 CSV 生成；86 项测试通过。
- `bash v17.5/verify.sh --long`：maturity 1 passed、order 2 passed、user-costs 4 passed、round-growth 1 passed、tails 2 passed（`research/scenarios/user-costs.test.tolk` 的票据留存期望已由旧 0.02 更新为 `TICKET_MIN_BALANCE = 0.1 GRAM`）。审计修复后需完整复跑并保留退出码 0 证据。
- 新产物哈希（Acton 1.1.0，完整清单见 [artifacts.sha256](artifacts.sha256)）：
  - JettonMaster 16.3.0：BOC 1,912 bytes，编译代码哈希 `1295F7CA239E4AE321CCC460C59B76A47886EA6C4634498FACC3FCECA301DE64`
  - JettonWallet 16.3.0：BOC 947 bytes，`13B0A5E30D8C2CD3A21F1814F587614E95719E6478213D2A39C3CE95878ABDDA`
  - RoundController 17.5.0：BOC 11,686 bytes，`20196A65B4A14E61EB5AC1D53CC2F9C56CB34A754134B1136AE803123A1D37C7`
  - StakeTicket 17.5.0：BOC 1,008 bytes，`446369410428B686EFF94B989086CE0E23EE418F976A1B0D358A61435BC722FD`

## 三、新 ABI/接口摘要（详见 INTEGRATION.md）

- Jetton 自定义消息：`A9TransferBounceNotice(0x6A9A0001)`、`A9BurnBounceNotice(0x6A9A0002)`、`A9TransferReceipt(0x6A9A0003)`、marker `A9_RECEIPT_REQUEST_OP(0x6A9A0004)`。
- 控制器新入站：`RetryTicketConfirm(0x5254000D)`、`TicketAddStakeAck(0x52540302)`、`TicketConfirmAck(0x52540409)`、`A9TransferBounceNotice`、`A9BurnBounceNotice`、`A9TransferReceipt`。
- `TicketAddStake` 增加 `owner`（460 bits）；`TicketClaimConfirm`/`TicketExitConfirm` 继续原 opcode/长度但改 RichBounce；新只读 `get_pending_ticket_confirm(address)`；新错误码 `NoPendingTicketConfirm = 249`、`DepositPending = 250`；新 reason `PAYOUT_QUEUE_REASON_DEPOSIT_REFUND = 3`；新常量 `MIN_RETRY_TICKET_CONFIRM_VALUE = 0.12 GRAM`。
- `ProtocolAux` 末尾追加 `pendingTicketConfirms` map<address, TicketConfirmPending>；`RoundMeta` 追加 `pendingDeposits: uint32`；`TicketStorage` 末尾追加 `confirmSeq: uint64`（1017 bits）；`TicketView` 仍为原 10 项。内部 `TicketClaimReq/TicketClaimConfirm/TicketExitConfirm/TicketConfirmAck.queryId` 语义为票据 confirmSeq（非用户 queryId）；`RetryTicketConfirm.queryId` 必须等于 getter 返回值。
- `verify.sh` 已移除“与 v17.3 Jetton 字节一致”的验收条件；改为冻结 v17.3/v17.4 只读检查 + v17.5 隔离副本确定性构建 + `artifacts.sha256` + ABI 布局检查 + 测试/覆盖率 + 离线算术/长期场景。

## 四、阶段 2 独立审计输入（必须另开独立审查，不得由实现者自批）

首轮独立审计报告：`/Users/yu1/Desktop/A9-上线核对-20261218/A9-v17.5-C-主网合约独立审计报告.md`（对象 `c906dde`，结论不放行）。复审对象：分支 `codex/a9-v175-c` 当前 HEAD 相对 `c906dde` 的审计修复提交（含 `confirmSeq`、`pendingDeposits`/`TicketAddStakeAck`、新测试与文档）。重点：
1. F1：RichBounce 解析（`originalBody` 引用完整性、`0xFFFFFFFE` 与 `0xFFFFFFFF` 互不误判）；bounce 发送方派生票据校验；活动轮与已中止轮精确回滚；`RoundMeta.pendingDeposits` 计数增减是否严格配对（入金接受 +1、`TicketAddStakeAck` -1、入金 bounce -1；伪造/重复 ack 是否只能 -1 且来自派生票据；票据入账成功但 ack 丢失导致 `DepositPending` 卡死的边界与恢复/运营影响；`SettleRound`/`AbortRound` 锁是否覆盖全部路径）；`EvDepositAccepted`/`EvDepositBounced`/`EvUserPayoutQueued(reason=3)` 索引冲正。
2. F2：第二跳 bounce 通知的余额恢复、通知金额/queryId、`NoBounce|IGNORE_ERRORS` 不再 bounce 环；控制器仅接受 `ownWallet` 发送方；用户/团队/销毁三类失败与重复/陈旧通知；普通非合约 owner 收到未知通知的兼容影响；`IGNORE_ERRORS` 静默丢失通知/回执的残余（V5）；F8 状态膨胀。
3. F3：`senderWallet` 校验、真实第三方 marker 伪造、伪造直接回执；控制器配置 `codes.jettonWalletCode` 与 master 内嵌钱包代码一致性（V6 部署前置）；raw/tagged marker 解析与标准 TEP-74 兼容；`ReturnExcessesIgnore` no-op 兼容影响。
4. F4：`TICKET_MIN_BALANCE=0.1` 覆盖 2,435 轮与 12 年一次领取；审计实测 12 年领取后仅余约 0.01272 GRAM、21 年需票据+控制器/用户钱包充值、28 年冻结后普通转账无法解冻、0.11 控制器 7 年冻结（V3）；0.12 GRAM 入金门槛与空 body 充值；主网部署前长期 TON 租金预算/监控条件是否被文档如实披露。
5. F5：`TicketStorage.confirmSeq` 请求级绑定（每次 `beginRequest` 递增、bounce 回退、`TicketClaimReq/TicketEarlyExitReq/Confirm/Ack.queryId` 均为 confirmSeq）；仅 `msg.queryId == st.confirmSeq` 时改账；`pending==true` 应用一次、`pending==false` 同序号幂等 ack 不改账、旧/未知序号忽略且不 ack；`RetryTicketConfirm.queryId == pending.queryId` 校验；`pendingTicketConfirms` 覆盖/陈旧记录；旧 ack 清不掉新 pending；同用户 queryId 复用、claim/exit 交叉重放、部分退出并发新入金、真实 ack 丢失重试；`TicketStorage` 1017 bits ≤1023 与字段顺序/派生；`RetryTicketConfirm` 0.12 入站/0.1 转发及欠费 >0.1 边界。
6. 新 Jetton 钱包/主币：TEP-74/89 兼容、无 marker 回归、新代码哈希/地址一致性、metadata URI 与部署前重新生成、`get_jetton_data` 内嵌代码与 `JettonWallet.json` 一致。
7. 残余与文档：F6（V8）、F7 部分（V7）、F8/F9/F10（V9）、F11 已关闭（V10）；V5/V6/V11 文档一致性；V12 测试覆盖是否补齐；V13 长期场景必须完整复跑 `verify.sh --long`（含 tails 退出码 0）；v17.3/v17.4 冻结文件未改。
8. 输出：复审报告写到 `/Users/yu1/Desktop/A9-上线核对-20261218/A9-v17.5-C-主网合约独立审计复审报告.md`（或更新原报告并注明复审轮次），明确 **放行 / 条件放行 / 不放行**、每项严重级别、证据行号、未覆盖项。独立复审未放行或未获业主确认前不得进入阶段 3（Cloudflare 备份清理、新仓库、新生产环境、主网部署/签名/注资/铸币/开放开关）。

## 五、未做事项（明确）
- 未动旧 A9 Cloudflare（39 D1、约 35 Worker、Pages、队列/KV/Cron/域名）。
- 未创建 `~/Desktop/A9` 新仓库或新 Cloudflare 后端。
- 未部署主网、未签名、未铸币、未注资、未弃权、未开放业务开关。
- 未做 F6/F8/F9/F10；F7 仅部分修复。
- 未修改 v17.3/v17.4 冻结包、旧部署包或既有 D1 迁移。
- 未提交构建产物 `build/`、`gen/`、`.acton/`、`coverage.txt`、`output/`（均被忽略）。

---

## 第 6 节 E1（2026-12-18，`codex/a9-v175-deposit-recovery`）

**变更**：按复审 §2.2 残余 1/2/3 补做逐笔入金确认恢复：

- `RoundMeta` 追加 `nextDepositSeq: uint32`；`Storage` 顶层追加 `pendingDepositRecords: map<uint64, PendingDepositRecord>`（`PendingDepositRecord{roundId, owner, amountRaw, isEarly}`）；`PendingDepositRecord` 新类型；`ProtocolAux` 未改（仍 4 refs）。
- `TicketStorage` 追加 `appliedDeposits: map<uint64, uint8>`（数据 1017 → **1018 bits**，空 map 无引用；票据代码 BOC 1008 → 1270 字节）；`TicketAddStake` 增加 `depositId: uint64`；`TicketAddStakeAck` 增加 `depositId: uint64`。
- 新消息：`RetryDepositAck(0x5254000E)`、`TicketDepositAckReq(0x52540308)`、`TicketDepositSettled(0x52540309)`；新只读：`get_pending_deposit(uint64)`；`RoundView` 末尾追加 `pendingDeposits: uint32`；新常量 `MIN_RETRY_DEPOSIT_ACK_VALUE = 0.05 GRAM`、`DEPOSIT_SETTLED_VALUE = 0.005 GRAM`。
- 票据 `TicketAddStake` 对同 `depositId` 幂等（只重发 ack 不记账）；`TicketDepositAckReq` 仅 `st.rc` 可发且只对 `appliedDeposits` 已存在的 `depositId` 重发 ack；`TicketDepositSettled` 删除记录并 `returnExcess(owner, 0)`。
- 主控 `handleTicketAddStakeAck` 按 `depositId` 记录删除并 `pendingDeposits -1`（重复/未知 ack 不再扣减），随后以 0.005 GRAM 发送 `TicketDepositSettled`；bounce 按 `depositId` 记录匹配后才回滚/退款；新增 `handleRetryDepositAck`；票据 `onBouncedMessage` 仅在 `pending && qid == confirmSeq` 时改状态。
- 测试：新增 `tests/f6-deposit-recovery.test.tolk`（5 项，含用 cursor 截断真实消息链模拟 ack 未送达，非仅状态注入）；`f1-deposit-bounce` 伪造 bounce 字面量补 `depositId`；`f4`/`schedule` 21 年样本改为断言冻结（主因是票据代码 BOC 1008→1270 字节使租金上升，21 年样本在 compute 前冻结、TON 余额耗尽，A9 本金与票据记账未改写）；`claim-format`/`protocol` 更新票据 1018 bits、Storage 978 bits / ≤4 refs。
- 产物：`cd v17.5 && acton build`；`acton test tests --fail-fast=false --color never` → **91 passed in 14 files**；`bash v17.5/verify.sh` 退出 0；`bash v17.5/verify.sh --long`（日志 `~/Desktop/A9-上线核对-20261218/v175-recovery-verify-long.log`）；两次干净构建哈希一致，`artifacts.sha256` 更新（JettonMaster/JettonWallet 未变；RoundController `e91da0b1…`/hash `64DF8BD5…` 12560 BOC bytes；StakeTicket `53b91fd8…`/hash `512EE065…` 1270 BOC bytes）。
- 状态：本地实现、测试、验证完成；**待独立复审与业主确认**。未改 v17/v17.4 冻结目录，未改正式工作树，未执行任何云端/链上操作。
