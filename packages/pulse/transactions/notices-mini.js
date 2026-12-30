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
    case 'BLIND_INVITE_SHORTAGE':
      return t('本档邀请奖励的卡片余量不足，未创建订单。','Not enough referral cards remain for this tier. No order was created.');
    case 'CARD_SUPPLY_EXHAUSTED':
    case 'CHEST_CARD_SHORTAGE':
      return t('本档冲关卡余量不足，暂时无法下单。','Not enough cards remain for this tier. Ordering is paused.');
    case 'PROMO_BUDGET_EXHAUSTED':
      return t('本档 A9 加赠余额不足，暂时无法下单。','The A9 bonus budget cannot cover this tier. Ordering is paused.');
    case 'SOLD_OUT':
    case 'EXCEEDS_POOL':
      return t('本档 A9 可用额度不足，暂时无法下单。','Not enough A9 remains for this tier. Ordering is paused.');
    case 'QUOTE_CHANGED':
      return t('价格、费用或收款地址有变化，请重新查看订单。','The price, fee or recipient changed. Review the order again.');
    case 'CHECKOUT_CHANNEL_CLOSED':
    case 'TELEGRAM_CHANNEL_CLOSED':
    case 'LIVE_FUNDS_DISABLED':
      return t('暂不接受新支付，已有订单可在金库查看。','Payments are paused. Find your existing orders in Vault.');
    case 'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA':
      return t('请从 Telegram 重新打开并登录，或改用网页版支付。','Reopen from Telegram and sign in, or pay on the website.');
    case 'TELEGRAM_INIT_DATA_INVALID':
      return t('Telegram 登录信息无效或已过期。请从 Telegram 重新打开并登录，或改用网页版。',
        'Your Telegram sign-in is invalid or expired. Reopen A9 in Telegram and sign in again, or use the website.');
    case 'TELEGRAM_LINK_CONFLICT':
      return t('钱包和账号不匹配，不能改绑其他 Telegram 账号。请用原钱包和账号登录，或使用网页版。',
        'This wallet and Telegram account do not match. You cannot change the link here. Use the original wallet and account or sign in on the website.');
    case 'AUTH_REQUIRED':
    case 'SESSION_CHANGED':
      return t('登录已过期或钱包已切换，请重新连接钱包。','Your session expired or the wallet changed. Reconnect to continue.');
    case 'PROOF_INVALID':
      return t('无法确认登录信息，请重新连接钱包。','Sign-in could not be verified. Reconnect your wallet.');
    case 'NETWORK_MISMATCH':
      return t('钱包网络不对。请切换到 TON 正式网络后重试。','Wrong wallet network. Switch to the live TON network and try again.');
    case 'TIMEOUT':
      return t('连接超时，请稍后重试。','Connection timed out. Please try again.');
    case 'API_UNAVAILABLE':
      return t('网络或服务暂不可用，请检查网络后重试。','Could not connect. Check your network and try again.');
    case 'WALLET_CANCELLED':
      return t('已取消连接。','Connection cancelled.');
    // D-12 (d12-newbie contract): starter-card global quota exhausted.
    case 'NEWBIE_CARD_QUOTA_EXHAUSTED':
    case 'PROMO_CARD_QUOTA_EXHAUSTED':
      return t('新人 20 张 T1 已领完（限量 50,000 份 / 1,000,000 张），感谢参与。',
        'Starter T1 cards are all claimed (limited to 50,000 claims / 1,000,000 cards).');
    default:
      return '';
  }
}
