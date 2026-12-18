/**
 * A9 协议链上操作码与预付 Gas 常量单一源
 * - 供交易构建器（v15-tx.js）与 UI 展示层共享，避免 UI 页面为了读 Gas 常量静态拉取完整 BOC 构建代码
 */

export const V15_OPCODES = Object.freeze({
  JETTON_TRANSFER: 0x0f8a7ea5,
  STAKE_DEPOSIT_V16: 0x52540010,
  STAKE_DEPOSIT_V17: 0x52540010,
  TICKET_CLAIM: 0x52540303,
  TICKET_EARLY_EXIT: 0x52540306,
});

export const V15_GAS = Object.freeze({
  STAKE_FORWARD_NANO: '150000000',       // 0.15 GRAM forward to RoundController
  STAKE_TOTAL_NANO: '300000000',         // 0.30 GRAM attached to user's JettonWallet
  CLAIM_NANO: '220000000',               // 0.22 GRAM attached to StakeTicket (normal claim / stop-loss refund)
  DUAL_CLAIM_NANO: '340000000',          // 0.34 GRAM attached to StakeTicket (EarlyExit / 30% Instant Cashout dual-action)
  PROMO_FEE_NANO: '60000000',            // 0.06 GRAM user-covered gas to promo hot wallet
  A9_JETTON_TRANSFER_NANO: '120000000',  // 0.12 GRAM attached to user's A9 JettonWallet per P2P transfer
  A9_JETTON_FORWARD_NANO: '1',           // minimal forward_ton_amount carrying the text-comment memo
});
