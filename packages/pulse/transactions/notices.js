import {failureNotice as commonNotice} from './notices-mini.js';

export function failureNotice(error,t) {
  switch (String(error?.code || '')) {
    case 'CHEST_CARD_SHORTAGE':
      return t('这一档的赠卡不够，未创建订单。请换一档或稍后再试。','Not enough cards for this tier. No order was created. Choose a different tier or try later.');
    case 'HOT_WALLET_LOW_INVENTORY':
      return t('这一档暂时缺货，未开始购买。','This tier is out of stock. No new purchase started.');
    case 'HOT_WALLET_BELOW_HARD_STOP':
      return t('库存不足，已暂停购买。请稍后再试。','Stock is low. Purchases are paused. Please try again later.');
    case 'ORDER_NOT_FOUND':
      return t('暂时查不到原订单，请稍后再查。不要重复付款。','Original order not found yet. Check again later. Do not pay again.');
    case 'ATTEMPT_CONFLICT':
      return t('正在核对上笔订单，请先查看原订单。不要改选其他商品或重复付款。','Your previous order is being checked. Reopen it first. Do not change your selection or pay again.');
    case 'STORAGE_UNAVAILABLE':
      return t('无法安全保存购买记录，已停止付款。','Payment stopped because your purchase details could not be saved safely.');
    default:
      return commonNotice(error,t);
  }
}
