export function failureNotice(error, t) {
  const code = String(error?.code || '');
  switch (code) {
    case 'RATE_LIMITED': {
      const seconds = error.retryAfterSec;
      if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 300)
        return t('操作太频繁，请稍后重试。','Too many requests. Please try again later.');
      return t('操作太频繁，请在 '+seconds+' 秒后重试。',
        'Too many requests. Try again in '+seconds+(seconds === 1 ? ' second.' : ' seconds.'));
    }
    case 'CHEST_CARD_SHORTAGE':
      return t('此档赠卡不足，未建单。请换一档或稍后再试。','Not enough cards for this tier. No order was created. Choose a different tier or try later.');
    case 'HOT_WALLET_LOW_INVENTORY':
      return t('当前档位库存不足，未能开始新购买。','Insufficient inventory for this tier. No new purchase started.');
    case 'HOT_WALLET_BELOW_HARD_STOP':
      return t('库存保护已暂停新购买，请稍后再试。','New purchases paused by inventory protection. Try later.');
    case 'ORDER_NOT_FOUND':
      return t('暂时查不到原单，请稍后再查，勿重复付款。','Original order not found yet. Check again later. Do not pay again.');
    case 'QUOTE_CHANGED':
      return t('价格、费用或收款地址有变化，请重新查看订单。','The price, fee or recipient changed. Review the order again.');
    case 'CHECKOUT_CHANNEL_CLOSED':
    case 'TELEGRAM_CHANNEL_CLOSED':
    case 'LIVE_FUNDS_DISABLED':
      return t('暂不接受新支付，已有订单可在金库查看。','Payments are paused. Find your existing orders in Vault.');
    case 'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA':
      return t('请从 Telegram 重新进入并登录，或使用网页渠道支付。','Reopen from Telegram and sign in, or pay on the website.');
    case 'TELEGRAM_INIT_DATA_INVALID':
      return t('Telegram 启动身份无效或已过期。请关闭后从 Telegram 重新打开并登录，或改用网页渠道。',
        'Telegram launch identity is invalid or expired. Reopen from Telegram and sign in again, or use the web channel.');
    case 'TELEGRAM_LINK_CONFLICT':
      return t('该钱包已绑定其他 Telegram 账号，无法改绑。请使用原账号，或改用网页渠道。',
        'This wallet is linked to another Telegram account and cannot be re-linked. Use the original account or the web channel.');
    case 'AUTH_REQUIRED':
    case 'SESSION_CHANGED':
      return t('登录已过期或钱包已切换，请重新连接钱包。','Your session expired or the wallet changed. Reconnect to continue.');
    case 'PROOF_INVALID':
      return t('登录确认已失效，请重新连接钱包。','Sign-in could not be verified. Reconnect your wallet.');
    case 'NETWORK_MISMATCH':
      return t('请将钱包切换到 TON 主网后重试。','Switch your wallet to TON mainnet and retry.');
    case 'TIMEOUT':
      return t('连接超时，请稍后重试。','Connection timed out. Please try again.');
    case 'API_UNAVAILABLE':
      return t('网络或服务暂不可用，请检查网络后重试。','Could not connect. Check your network and try again.');
    case 'WALLET_CANCELLED':
      return t('已取消连接。','Connection cancelled.');
    case 'ATTEMPT_CONFLICT':
      return t('上一笔购买条件仍在核验，请先恢复原单，不要切换条件重付。','The previous purchase is still being checked. Resume that order before changing conditions.');
    case 'STORAGE_UNAVAILABLE':
      return t('无法安全保存本次购买尝试，已停止付款。','This purchase cannot be safely resumed, so payment was stopped.');
    // D-12 (d12-newbie contract): starter-card global quota exhausted.
    case 'NEWBIE_CARD_QUOTA_EXHAUSTED':
    case 'PROMO_CARD_QUOTA_EXHAUSTED':
      return t('新人 20 张 T1 已领完（限量 50,000 份 / 1,000,000 张），感谢参与。',
        'Starter T1 cards are all claimed (limited to 50,000 claims / 1,000,000 cards).');
    default:
      return '';
  }
}
