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
      return t('本档邀请奖励卡不足，未下单。','Not enough referral cards. No order placed.');
    case 'CARD_SUPPLY_EXHAUSTED':
      // A pause, first-purchase reserve and exhausted supply share this code.
      return t('本档冲关卡暂不可用。如有原单，请先核对，勿重复付款。','Cards unavailable for this tier. Check any existing order before paying again.');
    case 'PENDING_ORDER_LIMIT':
      return t('已有订单等待确认，请先查看原单，勿重复付款。','An order is pending. Check it before paying again.');
    case 'CHEST_CARD_SHORTAGE':
      return t('本档冲关卡暂不可用，未创建订单。请换档或稍后再试。','Cards unavailable for this tier. No order created. Choose another tier or try later.');
    case 'STARTER_MINIMUM':
      return t('新人卡交易前，买卖双方的可用净余额各需至少 100 A9。','Both sides need a net available balance of at least 100 A9 before trading starter cards.');
    case 'BALANCE_PENDING':
      return t('余额待核对。请查看原单，勿重复付款。在售挂单仍可撤回。','Balance pending. Check your order. Do not pay again. Open listings can still be cancelled.');
    case 'SIGNING_ORDER_RECHECK_REQUIRED':
    case 'SIGNING_REVIEW_UNKNOWN':
    case 'SUBMISSION_UNKNOWN':
      return t('请核对原交易，勿重复签名。','Check the original transaction. Do not sign again.');
    case 'CARD_NOT_AVAILABLE':
    case 'CARD_NOT_FUSABLE':
    case 'CARD_NOT_TRADABLE':
      return t('卡片不可用。请刷新金库核对状态。','Card unavailable. Refresh your vault to check its status.');
    case 'FUSION_MIXED_TRADABILITY':
      return t('新人卡须单独合成，绑定卡不能与可交易卡混用。','Fuse starter cards separately. Do not mix bound and tradable cards.');
    case 'PROMO_BUDGET_EXHAUSTED':
      return t('本档加赠 A9 不足，暂停下单。','Not enough bonus A9. Orders paused for this tier.');
    case 'SOLD_OUT':
    case 'EXCEEDS_POOL':
      return t('本档 A9 可用额度不足，暂不可下单。','Not enough A9. Orders paused for this tier.');
    case 'POOL_CHANGED':
      return t('奖池已变化，请刷新并重新核对剩余概率。','Stock changed. Refresh and review the remaining odds.');
    case 'QUOTE_CHANGED':
      return t('价格、费用或收款方有变，请重新查看订单。','Price, fee or recipient changed. Review the order.');
    case 'CHECKOUT_CHANNEL_CLOSED':
    case 'TELEGRAM_CHANNEL_CLOSED':
    case 'LIVE_FUNDS_DISABLED':
      return t('新支付暂停，原单可在金库查看。','Payments paused. Find existing orders in Vault.');
    case 'TELEGRAM_CHANNEL_REQUIRES_INIT_DATA':
      return t('从 Telegram 重新打开并登录，或改用网页版支付。','Sign in again via Telegram or pay on the website.');
    case 'TELEGRAM_INIT_DATA_INVALID':
      return t('Telegram 登录无效或过期。请重新打开小程序登录，或用网页版。',
        'Telegram sign-in expired or invalid. Reopen the Mini App or sign in on the web.');
    case 'TELEGRAM_LINK_CONFLICT':
      return t('钱包和账号不匹配，不可改绑。请用原钱包和账号登录，或使用网页版。',
        'Wallet and Telegram account do not match. Relinking is unavailable. Use the original pair or sign in on the web.');
    case 'AUTH_REQUIRED':
    case 'SESSION_CHANGED':
      return t('登录过期或钱包已切换，请重新连接钱包。','Session expired or wallet changed. Reconnect your wallet.');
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
