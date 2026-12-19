// D-09 / D-13: shared, user-facing failure copy for wallet/sign-in and payment
// actions. Never includes internal detail beyond the stable public error code.
// Callers may append the code themselves for unknown failures.
export function failureNotice(error, t) {
  const code = String(error?.code || '');
  switch (code) {
    case 'QUOTE_CHANGED':
      return t('报价、费用或收款地址已更新，请刷新订单后重新核对。切勿重复付款。',
        'Quote, fee or recipient changed. Refresh and review the order. Do not pay twice.');
    case 'CHECKOUT_CHANNEL_CLOSED':
    case 'TELEGRAM_CHANNEL_CLOSED':
      return t('当前渠道暂未开放新支付。如已提交付款，请到金库查单，切勿重复付款。',
        'New payments are unavailable on this channel. If you already paid, check Vault orders. Do not pay twice.');
    case 'LIVE_FUNDS_DISABLED':
      return t('新支付暂未开放（资金总闸已关闭）。如已付款，请到金库查单，切勿重复付款。',
        'New payments are closed by the live-funds switch. If you already paid, check Vault orders. Do not pay twice.');
    case 'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA':
      return t('Mini 内新支付需要先绑定 Telegram 身份：请在 Telegram 中打开并重新登录后再支付，或改用网页渠道。如已付款，请勿重复付款。',
        'New Mini payments require a Telegram identity: reopen inside Telegram and sign in again, or use the web channel. If you already paid, do not pay twice.');
    case 'TELEGRAM_INIT_DATA_INVALID':
      return t('Telegram 启动身份无效或已过期。请关闭后从 Telegram 重新打开并登录，或改用网页渠道。',
        'Telegram launch identity is invalid or expired. Reopen from Telegram and sign in again, or use the web channel.');
    case 'TELEGRAM_LINK_CONFLICT':
      return t('该钱包已绑定其他 Telegram 账号，无法改绑。请使用原账号，或改用网页渠道。',
        'This wallet is linked to another Telegram account and cannot be re-linked. Use the original account or the web channel.');
    case 'AUTH_REQUIRED':
    case 'SESSION_CHANGED':
      return t('登录已失效或钱包已切换，请重新连接钱包后再试；切勿重复付款。',
        'Sign-in expired or the wallet changed. Connect the wallet again before retrying. Do not pay twice.');
    case 'PROOF_INVALID':
      return t('钱包签名校验未通过，请重新登录后再试；切勿重复付款。',
        'Wallet proof verification failed. Sign in again before retrying. Do not pay twice.');
    case 'NETWORK_MISMATCH':
      return t('钱包网络不符，请切换到 TON 主网后重试。',
        'Wrong wallet network. Switch to TON mainnet and retry.');
    case 'TIMEOUT':
      return t('服务响应超时，请稍后重试；请勿重复付款。',
        'The service timed out. Retry later. Do not pay twice.');
    case 'API_UNAVAILABLE':
      return t('网络或服务暂不可用，请检查连接后重试；请勿重复付款。',
        'Network or service unavailable. Check your connection and retry. Do not pay twice.');
    // D-12 (d12-newbie contract): starter-card global quota exhausted.
    case 'NEWBIE_CARD_QUOTA_EXHAUSTED':
    case 'PROMO_CARD_QUOTA_EXHAUSTED':
      return t('新人 20 张 T1 已领完（限量 50,000 份 / 1,000,000 张），感谢参与。',
        'Starter T1 cards are all claimed (limited to 50,000 claims / 1,000,000 cards).');
    default:
      return '';
  }
}
