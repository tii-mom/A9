import {icon} from './primitives.js';

// Standard timing only. Testnet reports its independently verified periods above this guide.
export function roundGuide(t, row) {
  return `<section class="rule loss-guide">
    <h3>${icon('shieldAlert',18)}${t('未通关或提前解押会扣多少？','How much could I lose?')}</h3>
    <p>${t('未通关时，按每笔本金的到账时间计算损失。','On failure, loss depends on the credit time of each deposit.')}</p>
    <details class="loss-timing"><summary>${t('分两段到账怎么算？','What if my stake arrives in parts?')}${icon('chevronRight',15)}</summary>
    <p>${t('每段单独算。开轮后不足 6 小时到账的部分扣 5%，满 6 小时起到账的部分扣 10%。','If the round fails, count from the moment it opened. Deposits credited before hour 6 lose 5%. At exactly hour 6 or later, they lose 10%. If a stake spans both periods, each part is calculated separately.')}</p></details>
    ${row(t('开轮后不足 6 小时入账','Credited before hour 6'),'5%')}
    ${row(t('开轮满 6 小时起入账','Credited at hour 6 or later'),'10%')}
    ${row(t('锁仓期内提前解押','Early exit during staking'),'15%')}
    <p class="card-final">${t('锁仓后卡不退。提前解押后，本轮不能再参加。','Used cards are not returned. If you exit early, you can’t re-enter this round.')}</p>
  </section>
  <ol class="round-steps">
    <li>${icon('cards',18)}<h3>${t('选卡锁仓','Stake once')}<span>${t('24 小时','24 hours')}</span></h3>
      <p>${t('每轮选 <b>1–3 张卡</b>，新人 T1 最多 1 张，转手后也一样。备好等额 A9 和 GRAM 网络费。','Use <b>1–3 cards</b> once per round, including at most 1 starter T1, even if purchased. Bring the matching A9 and GRAM for fees.')}</p></li>
    <li>${icon('target',18)}<h3>${t('冲价','Reach the target')}<span>${t('12 小时','12 hours')}</span></h3>
      <p>${t('12 小时内<b>至少 8 小时</b>均价达标才通关。算均价时，价格持续越久，权重越高。','Prices that last longer count more in each hourly average. To pass, <b>at least 8 of 12</b> hourly averages must reach the target. Settlement follows.')}</p></li>
    <li>${icon('wallet',18)}<h3>${t('通关领奖','Claim after a pass')}</h3>
      <p>${t('结算后可申请领回<b>全部本金 + 个人奖金的 20%</b>。其余奖金从结算起分 <b>14 天</b>逐秒解锁。实际到账请查钱包。','After settlement, you can claim <b>all your principal plus 20% of your reward</b>. The rest unlocks every second over <b>14 days</b>. Check your wallet for receipt.')}</p></li>
  </ol>`;
}
