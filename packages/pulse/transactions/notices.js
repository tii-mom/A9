import {failureNotice as commonNotice} from './notices-mini.js';

export function failureNotice(error,t) {
  switch (String(error?.code || '')) {
    case 'CHEST_CARD_SHORTAGE':
      return t('此档赠卡不足，未建单。请换一档或稍后再试。','Not enough cards for this tier. No order was created. Choose a different tier or try later.');
    case 'HOT_WALLET_LOW_INVENTORY':
      return t('当前档位库存不足，未能开始新购买。','Insufficient inventory for this tier. No new purchase started.');
    case 'HOT_WALLET_BELOW_HARD_STOP':
      return t('库存保护已暂停新购买，请稍后再试。','New purchases paused by inventory protection. Try later.');
    case 'ORDER_NOT_FOUND':
      return t('暂时查不到原单，请稍后再查，勿重复付款。','Original order not found yet. Check again later. Do not pay again.');
    case 'ATTEMPT_CONFLICT':
      return t('上一笔购买条件仍在核验，请先恢复原单，不要切换条件重付。','The previous purchase is still being checked. Resume that order before changing conditions.');
    case 'STORAGE_UNAVAILABLE':
      return t('无法安全保存本次购买尝试，已停止付款。','This purchase cannot be safely resumed, so payment was stopped.');
    default:
      return commonNotice(error,t);
  }
}
