import {icon} from './primitives.js';

// Standard timing only. Testnet reports its independently verified periods above this guide.
export function roundGuide(t, row) {
  return `<section class="rule loss-guide">
    <h3>${icon('shieldAlert',18)}${t('会损失多少本金？','How much could I lose?')}</h3>
    <p>${t('没通关时，从开轮算起，看每笔本金何时到账。不到 6 小时损失 5%，刚好满 6 小时及之后损失 10%。同一笔锁仓分两段到账，各段分别计算。','If the round fails, count from the moment it opened. Deposits credited before hour 6 lose 5%. At exactly hour 6 or later, they lose 10%. If a stake spans both periods, each part is calculated separately.')}</p>
    ${row(t('开轮后不足 6 小时入账','Credited before hour 6'),'5%')}
    ${row(t('开轮满 6 小时起入账','Credited at hour 6 or later'),'10%')}
    ${row(t('锁仓期内提前解押','Early exit during staking'),'15%')}
    <p class="card-final">${t('锁仓后卡不退。提前解押后，本轮不能再参加。','Used cards are not returned. If you exit early, you can’t re-enter this round.')}</p>
  </section>
  <ol class="round-steps">
    <li>${icon('cards',18)}<h3>${t('选卡锁仓','Stake once')}<span>${t('24 小时','24 hours')}</span></h3>
      <p>${t('每轮限一次，选 <b>1–3 张卡</b>，新人免费卡最多 1 张。按卡面总额准备 A9，另备 GRAM 付网络费。','Use <b>1–3 cards</b> once per round, including at most 1 free starter card. Bring the matching A9 and GRAM for fees.')}</p></li>
    <li>${icon('target',18)}<h3>${t('冲价','Reach the target')}<span>${t('12 小时','12 hours')}</span></h3>
      <p>${t('每小时算一次均价。一个价格持续越久，对均价影响越大。12 小时中<b>至少 8 小时</b>的均价达到目标才通关。冲价结束后结算。','Prices that last longer count more in each hourly average. To pass, <b>at least 8 of 12</b> hourly averages must reach the target. Settlement follows.')}</p></li>
    <li>${icon('wallet',18)}<h3>${t('通关后申请领取','Claim after a pass')}</h3>
      <p>${t('结算后可申请领回<b>全部本金 + 个人奖金的 20%</b>。其余奖金从结算起分 <b>14 天</b>逐秒解锁。实际到账请查钱包。','After settlement, you can claim <b>all your principal plus 20% of your reward</b>. The rest unlocks every second over <b>14 days</b>. Check your wallet for receipt.')}</p></li>
  </ol>`;
}
